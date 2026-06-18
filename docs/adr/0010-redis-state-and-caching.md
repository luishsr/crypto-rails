# ADR-0010: Redis for hot state and caching

- Status: Accepted
- Date: 2026-06
- Deciders: Crypto Architecture, Core Banking, Security
- Tags: redis, caching, state, durability, performance

## Context

Beyond the authoritative ledger (Postgres, ADR-0005) and the event log (Kafka,
ADR-0001), the async services need a **fast shared state store** for high-RPS,
frequently-mutated, mostly-rebuildable data:

- `wallet` — the `address → {userId, asset, kind}` reverse map, hit on **every output of
  every block** (thousands of RPS, p99 < 5 ms target — [`09-high-load.md`](../architecture/09-high-load.md)).
- `chain-indexer` — confirmation cursors, the block-hash history ring buffer (ADR-0006),
  the pending-deposit set.
- `crypto-orchestrator` — durable saga `status`, the pending-credit store, batcher state.
- `signing-service` — idempotency cache, the **atomic** velocity counters, the nonce
  guard, and the **kill-switch** flag (ADR-0011).
- `gas-oracle` — the per-block fee-history cache (TTL < 1 block).

The store must be sub-millisecond, shared across stateless replicas, and support **atomic
read-modify-write** (velocity counters have a TOCTOU race if not atomic). The JD lists
*"Redis/DynamoDB for high-speed caching and state management"* explicitly. The crucial
design question is not just *what store* but **what is allowed to live there** — because
Redis is, by default, weaker on durability than Postgres.

## Decision

**Use Redis as the hot-state and cache layer for the async services**, with a hard rule on
durability: **Redis holds only derived, rebuildable, or cache state — never the sole copy
of authoritative value.**

What lives in Redis (owner in parentheses — single-writer per dataset):
- `address → {userId, asset, kind}` reverse map (`wallet`) — *backed by Postgres*,
  populated on `DeriveDepositAddress` and warmed on boot; a miss falls back to Postgres.
- Confirmation cursor, block-hash history ring buffer, pending-deposit set (`chain-indexer`).
- Saga `status`, pending-credit store (`crypto-orchestrator`).
- Idempotency cache, **atomic velocity counters** (WATCH/MULTI, bigint, no overflow),
  nonce guard, **kill-switch flag** (`signing-service`).
- Per-block fee/UTXO quote cache, TTL < 1 block (`gas-oracle`).

The durability rule, stated as invariants:
- **Authoritative value is in Postgres**: balances, postings, reservations, the
  address-of-record inventory. The ledger never reads its truth from Redis.
- **The record of facts is in Kafka**: every deposit/withdrawal/reorg fact is replayable
  from the log (30 d/90 d retentions).
- Therefore **Redis state must be reconstructable** from Postgres and/or a Kafka replay.
  The address map rebuilds from Postgres; confirmation cursors and saga status re-derive
  from replaying the relevant topics. Redis is a *performance and coordination* layer, not
  a *system of record*.
- **One exception that must survive restart for *safety*, not value: the kill-switch
  flag** — it is persisted (AOF/`appendfsync everysec`) so an engaged emergency stop is
  not lost on a Redis restart (a fail-safe must fail *safe*).

Redis is configured with **AOF persistence** so warm state survives a restart (faster
recovery than a cold rebuild), but correctness never *depends* on that persistence — it's
an optimization over the always-available rebuild path.

## Alternatives considered

### A. DynamoDB for hot state instead of Redis
- **Pros:** managed (no ops), durable by default (multi-AZ replication), elastic, native to
  our AWS estate; the JD lists it.
- **Cons (rejected for the *hot* path):** single-digit-**ms**, not sub-ms — too slow for a
  thousands-RPS `ResolveAddress` on the indexer's critical path. Atomic counters need
  conditional writes / transactions that are heavier and pricier than a Redis
  `WATCH/MULTI` or `INCRBY`; per-request billing at our RPS is costly; and Redis's rich
  types (sorted sets for the ring buffer, hashes, TTLs) fit this state more naturally. We
  *do* reach for Dynamo-class durability where it belongs — but the authoritative store is
  Postgres (ADR-0005), and the hot coordination layer wants in-memory latency. Dynamo is a
  reasonable backing/durability tier if we ever outgrow Redis persistence, not the hot
  path.

### B. Postgres-only — no Redis; serve hot reads and state from the database
- **Pros:** one fewer system; everything durable and transactional; no rebuild logic.
- **Cons (rejected):** putting **thousands of RPS of `ResolveAddress`** and per-block
  cursor churn on the ledger's database — or any Postgres — couples the hot read path to
  the ACID writer's resources and adds latency (network + disk + MVCC) the < 5 ms target
  can't absorb. Velocity counters and the fee cache would hammer the DB with hot-row
  contention. The whole point is to keep ephemeral, high-churn coordination state **off**
  the precious single-writer ledger. Postgres remains the *backing* store; Redis is the
  hot front.

### C. In-process memory (per-replica caches, no shared store)
- **Pros:** fastest possible (no network hop); zero extra infra.
- **Cons (rejected):** state wouldn't be **shared across stateless replicas** — two
  orchestrator instances would disagree on saga status, two signers on velocity (breaking
  the daily cap), defeating horizontal scaling. It also **fights the Node.js GC**:
  long-lived caches in the V8 heap bloat RSS and risk OOM ([`09-high-load.md`](../architecture/09-high-load.md)
  explicitly says "long-lived caches live in Redis, not the process heap"). Shared,
  off-heap state is a requirement, not a preference.

### D. Kafka-only state (rebuild all hot state by always replaying the log)
- **Pros:** the log is already the durable record; no second store.
- **Cons (rejected):** replay is for *recovery and reconciliation*, not for serving a
  point read in < 5 ms. You cannot answer "is this address ours?" or "what's the current
  saga status?" by scanning a topic on the hot path. Redis is the **materialized view** of
  what the log and Postgres imply, kept hot. (The log is precisely *how* we rebuild that
  view after a Redis loss — which is the safety net, Alt D's real role.)

## Consequences

### Positive
- **Sub-ms hot path**: `ResolveAddress` p99 < 5 ms and `gas-oracle` estimates served from
  cache at thousands of RPS, keeping load off Postgres and the nodes.
- **Shared, off-heap state** lets every async service scale horizontally behind Kafka
  partitions / the gateway NLB without divergent in-memory state, and without GC/OOM
  pressure.
- **Atomic coordination**: `WATCH/MULTI` velocity reservation closes the TOCTOU race on
  the daily cap; the nonce guard and idempotency cache enforce exactly-once signing
  (ADR-0007/0011).
- **Clear durability boundary**: value is in Postgres, facts in Kafka, *coordination* in
  Redis — a Redis loss is a performance event (rebuild), never a money-loss event.

### Negative
- **Another system to run** (HA, failover, memory sizing, persistence config).
- **Weaker default durability** than Postgres — hence the strict "nothing authoritative
  lives only here" rule, which is a discipline that must be enforced in review.
- **Cache-coherence cost**: the address map and fee cache can serve a momentarily stale
  value (bounded by TTL / fall-through to Postgres).

### Mitigations
- The durability rule is an **architectural invariant**, checked in code review: every
  Redis datum must be reconstructable from Postgres or a Kafka replay (the
  data-ownership table in [`04-microservices.md`](../architecture/04-microservices.md)
  records the backing store for each).
- **AOF persistence** speeds recovery; the **kill-switch** is explicitly persisted so a
  fail-safe survives restart.
- Cache misses **fall through** to the source of truth (Postgres) — slower but correct;
  fee cache TTL < 1 block bounds staleness; address map is warmed on boot for ~100% steady
  hit rate.
- Redis runs HA (replica + failover) so it isn't a single point of *availability* for the
  hot path.

## Related
- [ADR-0001](0001-event-driven-architecture.md) — Kafka replay is how Redis hot state is rebuilt.
- [ADR-0005](0005-double-entry-ledger-postgres.md) — Postgres holds authoritative value; Redis never does.
- [ADR-0006](0006-reorg-and-finality-handling.md) — confirmation cursor & block-history ring buffer live in Redis.
- [ADR-0009](0009-transaction-batching-and-throughput.md) — fee cache and batcher/saga state.
- [ADR-0011](0011-signing-policy-and-failsafes.md) — atomic velocity store, nonce guard, kill-switch.
- Architecture: [`09-high-load.md`](../architecture/09-high-load.md), [`04-microservices.md`](../architecture/04-microservices.md).
</content>
