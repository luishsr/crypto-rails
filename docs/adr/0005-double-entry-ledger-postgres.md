# ADR-0005: Immutable double-entry ledger on PostgreSQL

- Status: Accepted
- Date: 2026-06
- Deciders: Core Banking, Crypto Architecture, Finance, Compliance
- Tags: ledger, postgres, acid, money, double-entry, data-model

## Context

`ledger-core` is the **synchronous source of truth for value** — the one component that
must be strongly consistent (overview: *"the ledger is the source of truth for value;
the chain is the source of truth for facts"*). Everything else in the platform is
eventually consistent; this is the place where eventual consistency is forbidden.

Requirements that force the design:

- **Money correctness is absolute.** It must be *mathematically impossible to commit
  money into existence*. Every value movement must balance.
- **No floating point — ever.** `1e18` wei overflows `float64`; `0.1 + 0.2 ≠ 0.3` in
  binary float. Representing money as a float is a latent loss event.
- **Auditability / immutability.** A regulated custodian must answer "what happened to
  this money, and when" forever. History is append-only; you correct with a new entry,
  never an `UPDATE`.
- **ACID under concurrency.** Reserve-then-commit for withdrawals must be linearizable so
  a balance can't be double-spent while a chain tx is in flight.
- **One model for fiat and crypto.** Cents, satoshi, and wei must live in the same ledger
  so a unified balance and internal transfers (ADR-0002) are just postings.

## Decision

An **immutable, append-only, double-entry ledger on PostgreSQL.** (See the proto in
`proto/ledger/v1/ledger.proto` and [`04-microservices.md`](../architecture/04-microservices.md).)

- **Double-entry.** Every `PostTransaction` is a set of `Posting` legs that **MUST net to
  zero per asset** — enforced *inside* the DB transaction. Value only ever moves *between*
  accounts; it is never created or destroyed.
- **Sign convention (binding):** a `Posting.amount` is **signed — debit negative, credit
  positive**. The sum of all legs of a transaction is `0` per asset. A user deposit
  credits `USER_WALLET` (+) and debits `OMNIBUS_HOT` (−) within the same balanced
  transaction. Account types are fixed in the proto: `USER_WALLET` (a customer's
  spendable balance — a **liability** for us), `OMNIBUS_HOT`/`OMNIBUS_COLD` (pooled
  custody — assets we control), `FEE_INCOME`, `NETWORK_FEE`, `IN_FLIGHT`, `SUSPENSE`.
- **Money as integer minor units.** `Money = { asset, units, scale }`. `units` is a
  **signed integer in minor units carried as a decimal string** (because wei overflows
  `int64`); `scale` records the fractional digits (`ETH=18`, `BTC=8`, `USD=2`). Never a
  float, on the wire or in storage. The same shape is the frozen cross-language contract
  in `events/schemas.ts` (regex `/^-?\d+$/`).
- **Immutability in the database.** `UPDATE`/`DELETE` are blocked by triggers on the
  journal; the balanced-legs invariant is a `DEFERRABLE INITIALLY DEFERRED` constraint;
  idempotency is a `UNIQUE` index on `idempotency_key`. **Balances are derived (`SUM` of
  postings), never stored** — so they cannot drift from the journal.
- **Two-phase value movement.** Withdrawals `Reserve` (debit user → credit `IN_FLIGHT`)
  before the chain is touched, then `CommitReservation` (`IN_FLIGHT` → hot/network-fee,
  refunding the gas estimate vs. actual) on finality or `ReleaseReservation` on failure.
  `Reserve` serializes via `SELECT … FOR UPDATE` (linearizable).
- **PostgreSQL specifically**, not a NoSQL store, because the core requirement is a
  *multi-row, multi-account, all-or-nothing balanced write* — exactly what a relational
  ACID engine with deferred constraints and serializable isolation is built for.

## Alternatives considered

### A. Event sourcing only — the event log *is* the ledger; fold events for balances
- **Pros:** ultimate audit trail; naturally immutable; replayable; aligns with the
  event backbone (ADR-0001).
- **Cons (rejected as the *system of record*):** balances become a *projection* that is
  eventually consistent and expensive to query authoritatively. Enforcing
  "balance ≥ amount" at reserve time needs a **synchronous, linearizable** read of the
  current balance — which means materializing and locking a projection, i.e. rebuilding
  a database in front of the log. Cross-account balanced invariants ("legs net to zero,
  atomically") are awkward to enforce over an append-only stream. We *do* emit an
  event-sourced **projection** of the ledger (the `ledger.posting.recorded` outbox CDC
  feed, ADR-0007) into the lake — best of both — but the authoritative store is the ACID
  ledger.

### B. A mutable balances table (`UPDATE accounts SET balance = balance ± x`)
- **Pros:** trivial to read; tiny; fast.
- **Cons (rejected):** **no history** — you can't answer "why is this balance what it is."
  An `UPDATE` race or a bug silently corrupts money with no trail to reconstruct truth.
  No double-entry invariant, so money *can* be created by a one-sided write. It optimizes
  the one thing (current balance) that we can cheaply *derive* anyway, at the cost of the
  thing we can never recover (history). This is precisely the anti-pattern immutable
  double-entry exists to prevent.

### C. A SaaS ledger (e.g. a managed ledger API / "ledger-as-a-service")
- **Pros:** double-entry, immutability and reconciliation tooling out of the box; less to
  build; vendor handles scaling.
- **Cons (rejected):** the ledger is the **most sensitive, most regulated** component —
  outsourcing our source of truth for value means an external dependency in the critical
  path of every value movement, data-residency and licensing complications, vendor
  lock-in on the one thing we can least afford to migrate, and ceding control of the exact
  invariants (sign convention, idempotency semantics, reserve/commit) our sagas depend on.
  A double-entry ledger on Postgres is well-understood, ~zero-dependency (the Go core
  deliberately depends only on the stdlib), and fully ours.

### D. DynamoDB (or another NoSQL store) for the ledger
- **Pros:** elastic, managed, single-digit-ms, scales horizontally without sharding work;
  the JD even lists DynamoDB experience.
- **Cons (rejected *for the ledger*):** a balanced multi-leg posting is a **multi-item
  transaction with a cross-item invariant**. DynamoDB transactions exist but are capped
  (25/100 items), lack deferred constraints, and have no native "these rows must sum to
  zero" enforcement — you'd push the invariant into application code, exactly where money
  bugs hide. Strong cross-partition consistency and `SELECT … FOR UPDATE`-style
  serialization aren't its model. **We use Redis/Dynamo-style stores for *derived, hot,
  rebuildable* state (ADR-0010), and Postgres for the *authoritative, invariant-bound*
  ledger** — right tool, right job. A single ACID writer is correct-by-construction and
  fast enough (hundreds–low-thousands TPS, p99 < 25 ms); we scale reads with replicas and
  can later shard by `asset`/`owner_id` since cross-asset transactions are rare.

## Consequences

### Positive
- **Provably conservative**: legs-net-to-zero + immutability make it impossible to commit
  money into existence or to silently mutate history.
- **One ledger for fiat + crypto**: cents/satoshi/wei are all integer minor units;
  internal transfers and a unified balance are just postings.
- **Linearizable reserve/commit**: withdrawals can't double-spend in-flight balances.
- **Reconciliation-ready**: derived balances + `SUSPENSE`/`IN_FLIGHT` buckets + the CDC
  outbox support continuous proof-of-reserves (omnibus on-chain balance vs. liabilities).
- **Idempotent writes**: `UNIQUE(idempotency_key)` makes at-least-once delivery safe
  (ADR-0007) — replay returns the original transaction with `idempotent_replay=true`.

### Negative
- **Single-writer ceiling**: one ACID primary bounds write TPS; it scales vertically
  first, not infinitely horizontally.
- **Derived balances cost reads**: `GetBalance` is a `SUM`, heavier than reading a stored
  number (mitigated by replicas + caching for *display*).
- **Decimal-string money** is more cumbersome than a native number and demands discipline
  (bigint math, never float) across Go and TS.

### Negative → Mitigations
- Read load → **read replicas** serve `GetBalance` (display-grade eventual consistency);
  the primary is reserved for the linearizable write path; saga-critical reads hit the
  primary.
- Write ceiling → bounded connection pool (pgx/PgBouncer) turns spikes into backpressure,
  not a meltdown; a **sharding path by `asset`/`owner_id`** exists for later (cross-asset
  txns are rare, so most stay single-shard) — see [`09-high-load.md`](../architecture/09-high-load.md).
- Money discipline → `Money` is a single frozen type in proto *and* zod (regex-validated);
  bigints cross every wire as decimal strings; the Go core has `-race`-tested invariants.

## Related
- [ADR-0001](0001-event-driven-architecture.md) — why the ledger is *not* the event log, but bridges to it.
- [ADR-0002](0002-custodial-vs-noncustodial.md) — user balances as liabilities in this ledger.
- [ADR-0006](0006-reorg-and-finality-handling.md) — reorg rollback as *compensating* postings (immutability preserved).
- [ADR-0007](0007-idempotency-and-exactly-once.md) — the `UNIQUE(idempotency_key)` write path and the outbox CDC.
- [ADR-0010](0010-redis-state-and-caching.md) — why hot/derived state goes to Redis, not the ledger.
- Architecture: [`04-microservices.md`](../architecture/04-microservices.md), [`09-high-load.md`](../architecture/09-high-load.md), [`05-event-processing.md`](../architecture/05-event-processing.md).
</content>
