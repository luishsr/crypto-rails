# ADR-0001: Event-driven architecture on a Kafka/MSK log backbone

- Status: Accepted
- Date: 2026-06
- Deciders: Crypto Architecture, Core Banking, Security
- Tags: messaging, event-driven, kafka, integration, consistency

## Context

The platform straddles two worlds with fundamentally different consistency models
(see [`00-overview.md`](../architecture/00-overview.md)):

- **Banking is synchronous and strongly consistent.** `ledger-core` (Go) commits an
  ACID transaction or it doesn't; the balance is authoritative the instant the call
  returns.
- **Blockchains are asynchronous and only probabilistically final.** A deposit is a
  *fact observed over time*: detected in a block, then accruing confirmations, and even
  then reorg-revocable. Throughput is bursty (a block lands and N transfers appear at
  once), latency is seconds-to-minutes, and the producer (the chain) has no idea who
  is consuming.

We must bridge them without either corrupting the other. Concretely the integration
fabric has to:

1. **Decouple** a fast, lumpy producer (`chain-indexer` screening every output of
   every block across many chains, thousands of RPS) from slower stateful consumers
   (`crypto-orchestrator` sagas calling the ledger and signer).
2. Preserve **per-entity ordering** — a single user's deposit and withdrawal saga must
   be processed serially so we never race a reserve against a commit — without forcing
   a global total order that would kill throughput.
3. Survive consumer crashes and redeliver, and let us **replay history** for
   reconciliation, reorg re-evaluation, the data lake, and load testing.
4. Provide a durable **audit trail** of every fact, retained for a deliberate window
   per topic class.

The JD names this explicitly: *"design the asynchronous event-driven architecture …
using message brokers (Kafka or AWS MSK) to handle the asynchronous nature of
blockchain confirmations."*

## Decision

Adopt an **event-driven architecture with a log-based, partitioned, replayable broker
(Kafka API: Redpanda locally, AWS MSK in production)** as the backbone of the async
half of the platform.

- **Events are past-tense facts** (`chain.deposit.confirmed`), never commands.
  Commands ride request/reply gRPC or a small number of `*.requested` topics consumed
  by a single owner. (See [`05-event-processing.md`](../architecture/05-event-processing.md).)
- **Topics are keyed by the entity whose order matters** — `userId` for deposit/
  withdrawal sagas, `chain` for block/reorg streams, `accountId` for the ledger CDC
  feed. Per-partition ordering is the *only* ordering we rely on.
- **Retention is a contract, not a default**: 6 h for high-volume liveness
  (`chain.block.observed`), 30 d for replay/reconciliation (deposit/withdrawal facts),
  90 d / 365 d for incident- and compliance-grade facts (`chain.reorg.detected`,
  `signing.approval.granted`), long-lived for the immutable ledger CDC feed.
- The synchronous ledger publishes onto the bus only through a **transactional outbox**
  (ADR-0007), so the bus and the ACID core never disagree about what happened.

The log's three defining properties — **append-only, partitioned, retained** — map
directly onto our three needs: a durable audit fact, parallelism with per-key order,
and replay.

## Alternatives considered

### A. Synchronous orchestration / direct service-to-service calls
Have `chain-indexer` call `crypto-orchestrator` which calls the ledger inline; no bus.

- **Pros:** simplest mental model; no broker to operate; end-to-end latency is just the
  call chain.
- **Cons (rejected):** couples a bursty producer to the slowest consumer — a ledger
  hiccup or a signer outage would back-pressure straight into block ingestion and make
  us *miss blocks*, the one thing an indexer must never do. No buffer for a 1,000-event
  block. No replay: a consumer bug means the facts are simply gone. No natural audit
  log. Retrofitting back-pressure, retries, dead-lettering and history onto RPC is
  re-implementing a broker, badly.

### B. A different broker — RabbitMQ (or other smart-broker/AMQP queues)
- **Pros:** mature, great for work-queue fan-out, flexible routing, per-message acks.
- **Cons (rejected):** a *queue* deletes a message once acked — there is **no replay**,
  which we need for reconciliation, reorg re-evaluation, and lake backfill. Ordering
  guarantees are weak once you scale consumers or requeue. Partitioned per-key ordering
  (our correctness backbone) is not a first-class concept. It excels at "distribute
  tasks," but our problem is "retain and re-derive an ordered stream of facts" — a log,
  not a queue.

### C. AWS SQS/SNS
- **Pros:** fully managed, trivial ops, cheap at low volume, native to our AWS estate.
- **Cons (rejected):** standard SQS is unordered and at-least-once; FIFO SQS caps at
  ~300 msg/s/group (3,000 with batching) and 10 in-flight per group — far below
  block-burst fan-out. No long retention / replay (14 d max, and consuming deletes).
  SNS fan-out has no ordered, re-readable log. Good for notifications, not for an
  ordered, replayable settlement backbone.

### D. Kafka EOS / a broker-native exactly-once transactional pipeline as the primitive
Lean on Kafka transactions + idempotent producers to get exactly-once *delivery* and
treat that as the consistency model.

- **Pros:** removes some consumer-side dedup bookkeeping within a pure stream-to-stream
  topology.
- **Cons (rejected):** Kafka EOS only spans Kafka→Kafka; the moment an effect is an
  *external* side effect (a gRPC `PostTransaction`, a broadcast to a node, an HSM
  signature) the transactional boundary is broken and you are back to at-least-once at
  the edge. It also constrains topology and adds throughput cost. We instead assume
  **at-least-once everywhere** and make effects idempotent (ADR-0007) — simpler,
  uniform, and correct across the sync/async boundary. EOS is an optimization we can
  layer on inside pure streaming sub-paths, not the foundation.

### E. Event sourcing as the system of record (no separate ledger)
Make the log itself the authoritative store and derive balances by folding events.

- **Pros:** ultimate audit; one source of truth; trivially replayable.
- **Cons (rejected):** money demands a *synchronous, linearizable* "do I have the
  balance right now?" answer with an ACID guarantee — a folded projection over an
  eventually-consistent log cannot give that without effectively rebuilding a database
  in front of it. We keep the authoritative ledger in Postgres (ADR-0005) and use the
  log as the integration and audit fabric, with the ledger's own outbox as the bridge.

## Consequences

### Positive
- Producers and consumers scale and fail **independently**; a block burst is absorbed
  by the log, not pushed into the ledger.
- **Replay is first-class**: reconciliation, reorg re-evaluation, lake backfill, and
  load tests all re-consume real history (the 30 d/90 d retentions exist for exactly
  this; the load-test plan in [`09-high-load.md`](../architecture/09-high-load.md)
  replays 30 d of deposits).
- Per-partition ordering gives correctness (serial saga per user) **and** parallelism
  (up to the partition count) at once.
- A uniform envelope (`traceId`, `idempotencyKey`, `schemaVersion`) threads one user
  action across the sync and async halves and makes every topic observable the same way.

### Negative
- **Eventual consistency** is now explicit and must be designed around: a deposit is
  "pending" before "available," and UIs must show that.
- A broker is **operational surface**: partitions, consumer-group lag, retention sizing,
  DLQ triage, broker upgrades.
- **At-least-once forces idempotency** into every consumer (the cost we accept in
  ADR-0007) — there is no free exactly-once.
- Debugging is distributed: a single user action spans gRPC + Kafka hops (mitigated by
  `traceId`).

### Mitigations
- Lag is the **primary health signal**; we alert on consumer-group lag and indexer
  head-lag (derived from `chain.block.observed`) before customers notice.
- Bounded retry with backoff + jitter for transient failures; a `platform.dlq` (keyed
  by `originalTopic`, 14 d) parks poison messages with failure context for triage and
  replay.
- Partition counts (24 for hot saga topics) are sized well below user cardinality so
  load spreads evenly and parallelism has headroom.
- The transactional outbox (ADR-0007) closes the dual-write gap between the ACID ledger
  and the bus.

## Related
- [ADR-0005](0005-double-entry-ledger-postgres.md) — the synchronous source of truth the bus bridges *to*.
- [ADR-0006](0006-reorg-and-finality-handling.md) — why facts (detected/confirmed/reorg) flow as events.
- [ADR-0007](0007-idempotency-and-exactly-once.md) — at-least-once + idempotency + outbox; schema versioning.
- [ADR-0008](0008-grpc-protobuf-contracts.md) — the *command* side (gRPC) that complements these *facts*.
- [ADR-0010](0010-redis-state-and-caching.md) — where consumer hot state (cursors, saga status) lives.
- Architecture: [`00-overview.md`](../architecture/00-overview.md), [`05-event-processing.md`](../architecture/05-event-processing.md), [`04-microservices.md`](../architecture/04-microservices.md).
</content>
