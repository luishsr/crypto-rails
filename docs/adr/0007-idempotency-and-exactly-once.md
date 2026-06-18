# ADR-0007: Exactly-once *effect* via idempotency, the transactional outbox, and schema versioning

- Status: Accepted
- Date: 2026-06
- Deciders: Crypto Architecture, Core Banking
- Tags: consistency, idempotency, exactly-once, outbox, kafka, schema-evolution

## Context

Our backbone is at-least-once (ADR-0001): Kafka redelivers, retries re-fire, and a
producer that crashes between "publish" and "commit offset" will publish again. Yet the
*effects* must be exactly-once where they touch money: a deposit credited **once**, a
withdrawal signed and broadcast **once** (a second signature at a new nonce is an on-chain
double-spend), a reservation committed **once**. Overview convention #2 makes this binding:
*"At-least-once everywhere. Every state mutation is idempotent on a key derived
deterministically from the triggering fact."*

Two sub-problems:

1. **The consumer side.** Redelivery must not double-apply an effect.
2. **The producer side / dual-write.** The ledger must publish
   `ledger.posting.recorded` for *exactly* the transactions it committed — no ghost
   posting in the lake (published but not committed), no lost one (committed but not
   published). A naive "commit DB, then publish to Kafka" has a crash window between the
   two.

And payloads must **evolve** without a stop-the-world migration across a polyglot
(Go + TS) fleet.

## Decision

**Assume at-least-once delivery; make every effect idempotent on a deterministic key;
bridge the ledger to the bus with a transactional outbox.** Together this yields
**exactly-once *effect*** without distributed transactions.

**1. Deterministic idempotency keys from the triggering fact.** Carried in the shared
`Envelope.idempotencyKey` (see `events/envelope.ts`):
- Chain facts: `(chain, txHash, logIndex|vout)` — a replay of the same on-chain fact
  carries the same key.
- Saga commands: `withdrawal:<id>:reserve`, `:sign`; reservation `<rsv>:commit|release`.

**2. Idempotent effects at every sink:**
- **Ledger** — a `UNIQUE` index on `idempotency_key` is the single write path's guarantee
  (`PostTransaction`); replay returns the original `transaction_id` with
  `idempotent_replay=true`. Same key, **different** payload → `ALREADY_EXISTS` (a content
  fingerprint catches a bug/attack, not a benign replay).
- **Signer** — caches the first signature on `idempotency_key`; a replay returns the
  *same* signature, **never** a second one at a new nonce. Anti-replay payload binding and
  a per-sighash nonce guard back this (ADR-0011).
- **Orchestrator** — durable saga `status` + terminal-status guards; a redelivered
  `confirmed`/`failed`/`approval.granted` short-circuits to a no-op.
- **Offsets are committed only *after* the effect is persisted** — a crash redelivers
  (safe by the above) rather than loses.

**3. Transactional outbox for the ledger CDC.** The ledger writes the postings **and** an
outbox row in the **same ACID transaction**, so the event exists *iff* the money moved. A
relay (poller or Postgres logical decoding / Debezium) drains the outbox to Kafka
at-least-once; downstream dedups on `transactionId`. This is the single bridge from the
synchronous ledger to the asynchronous lake (see
[`05-event-processing.md`](../architecture/05-event-processing.md)).

**4. Schema versioning policy.** `Envelope.schemaVersion` (int, monotonically increasing):
- **Additive, backward-compatible** change (new optional field) → **keep** the version;
  old consumers ignore it, new consumers default it.
- **Breaking** change → **new version**; we **never reuse a version** for a breaking
  change. Producers may dual-write old+new during migration; consumers branch on
  `schemaVersion`. CI fails a breaking change that doesn't bump the version.
- The `Money` shape (`{asset, units, scale}`) is **frozen** and cross-language; new
  precision is expressed via `scale`, never a new type. (gRPC contracts get the analogous
  treatment via `buf breaking` — ADR-0008.)

## Alternatives considered

### A. Kafka exactly-once semantics (EOS) — transactions + idempotent producer
Use Kafka's read-process-write transactions to get exactly-once *delivery* and skip
consumer-side dedup.

- **Pros:** removes some dedup bookkeeping inside *pure* Kafka→Kafka stream stages.
- **Cons (rejected as the foundation):** EOS only spans Kafka. The instant an effect is an
  **external side effect** — a gRPC `PostTransaction`, an HSM signature, a node broadcast
  — it falls outside the Kafka transaction, and we're back to at-least-once at the edge,
  needing idempotency anyway. EOS also constrains topology and adds throughput cost. Since
  *all* our money-moving effects are external, making effects idempotent is **uniform and
  sufficient**; EOS would be extra machinery that still doesn't cover the cases that
  matter. (We may use it inside a pure streaming sub-path, never as the core guarantee.)

### B. A dedup store only — a shared "seen this key?" table/set, no per-sink idempotency
Check a central dedup store before applying any effect.

- **Pros:** one mechanism; conceptually simple.
- **Cons (rejected):** "check dedup store, then apply effect" is itself **not atomic** —
  a crash between the two re-opens the double-apply window the store was meant to close.
  Correctness then *still* depends on the sink's own transactional guarantee. So we put
  the idempotency **where the effect commits**: the ledger's `UNIQUE` index makes the
  check-and-apply a *single atomic write*; the signer caches atomically with the signature.
  A separate dedup store would be a weaker duplicate of guarantees the sinks already give.

### C. Dual-write with retries (commit DB, then publish; retry publish on failure)
- **Pros:** no outbox table; trivial to write.
- **Cons (rejected):** the classic **dual-write problem** — a crash *between* the DB commit
  and the publish loses the event (committed but never published) or, with naive retry,
  publishes a ghost (published but the txn rolled back). No retry policy closes the gap
  because the two systems don't share a transaction. The outbox closes it by making the
  event row part of the *same* ACID commit as the data.

### D. Change Data Capture straight off the journal table (no explicit outbox row)
Stream the postings table itself via logical decoding; no separate outbox table.

- **Pros:** no extra table; even less app code.
- **Cons (partially adopted):** the *relay* mechanism (logical decoding / Debezium) is
  exactly what we use to drain the outbox — but streaming the raw table couples the
  downstream event shape to the **physical schema** and emits low-level row mutations
  rather than a clean domain event. An explicit outbox row lets the ledger publish a
  *curated* `ledger.posting.recorded` event, decoupled from table layout, while still
  inheriting atomicity. So: outbox row for the contract, logical decoding as the drain.

## Consequences

### Positive
- **Exactly-once effect across the sync/async boundary** with no distributed transaction
  — replay, redelivery, and retries are all safe.
- **Replay is a feature, not a hazard** (ADR-0001): reconciliation, reorg re-evaluation,
  lake backfill, and load-test replays all re-apply idempotently to no-ops.
- **No dual-write gap**: the lake's CDC feed is exactly the set of committed ledger
  transactions.
- **Forward/backward-compatible evolution**: a polyglot fleet upgrades producers and
  consumers independently; the frozen `Money` shape never breaks.
- A **content fingerprint** on the idempotency key turns a same-key/different-payload event
  from a silent corruption into a loud `ALREADY_EXISTS` — catching bugs and tampering.

### Negative
- **Every consumer must be written idempotently** — discipline, not free; a forgotten
  dedup is a latent double-apply.
- **The outbox adds a table, a relay, and lag** (rows drain asynchronously) and downstream
  must dedup on `transactionId`.
- **Version branching** accumulates in consumers; migrations require dual-writing and
  eventual cleanup of old versions.

### Mitigations
- Idempotency keys are **deterministic and centralized** in the envelope, with documented
  derivations per fact class — not invented per consumer.
- The outbox relay is monitored on lag like any consumer; downstream dedup on
  `transactionId` makes its at-least-once delivery harmless.
- CI enforces the version-bump rule (and `buf breaking` the gRPC analogue); retentions
  (30 d/90 d/long) give a real replay window after a fix.
- Bounded retry with backoff + jitter, then `platform.dlq` (keyed by `originalTopic`) for
  poison messages, keeps a stuck message from blocking a partition.

## Related
- [ADR-0001](0001-event-driven-architecture.md) — at-least-once delivery is the premise; this is the response.
- [ADR-0005](0005-double-entry-ledger-postgres.md) — the `UNIQUE(idempotency_key)` write path and immutable journal the outbox rides on.
- [ADR-0006](0006-reorg-and-finality-handling.md) — deterministic keys make reorg re-evaluation safe.
- [ADR-0008](0008-grpc-protobuf-contracts.md) — `buf breaking` governs the gRPC analogue of schema evolution.
- [ADR-0011](0011-signing-policy-and-failsafes.md) — signer-side idempotency / anti-replay binding.
- Architecture: [`05-event-processing.md`](../architecture/05-event-processing.md), [`06-data-lake.md`](../architecture/06-data-lake.md).
</content>
