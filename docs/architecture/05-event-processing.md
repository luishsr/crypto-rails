# 05 — Event Processing

> The event-driven backbone. This document mirrors `packages/events/src/{topics,
> schemas,envelope}.ts` exactly — those files are the single source of truth; if
> they and this disagree, the code wins. Covers the topic taxonomy, the envelope,
> ordering/partitioning, at-least-once + idempotency, the ledger outbox, consumer
> groups & lag, retries/DLQ/replay, and schema evolution.

Infrastructure: **Redpanda/MSK** (Kafka API). Naming: `<domain>.<entity>.<event>`
in **past tense** — events are facts that already happened, never commands. Commands
ride request/reply gRPC or dedicated `*.requested` topics that a single owner
consumes.

## Topic taxonomy (mirrors `topics.ts`)

| Topic | Partitions | keyedBy | Retention | Producer | Purpose |
|---|---:|---|---|---|---|
| `chain.block.observed` | 12 | `chain` | 6 h | chain-indexer | every block header; liveness/lag metrics |
| `chain.deposit.detected` | 24 | `userId` | 30 d | chain-indexer | inbound transfer seen (NOT yet final) |
| `chain.deposit.confirmed` | 24 | `userId` | 30 d | chain-indexer | detected deposit reached per-asset finality |
| `chain.reorg.detected` | 12 | `chain` | 90 d | chain-indexer | canonical chain changed; orphaned tx hashes |
| `withdrawal.requested` | 24 | `userId` | 30 d | Banking API | user intent, post-validation (orchestrator consumes) |
| `withdrawal.signed` | 24 | `userId` | 30 d | orchestrator | signature produced; ready to broadcast |
| `withdrawal.broadcast` | 24 | `userId` | 30 d | orchestrator | tx submitted; awaiting inclusion |
| `withdrawal.confirmed` | 24 | `userId` | 30 d | chain-indexer | reached finality; reservation committed |
| `withdrawal.failed` | 24 | `userId` | 90 d | indexer/orchestrator | dropped/replaced/reverted/policy; reservation released |
| `signing.approval.granted` | 6 | `approvalId` | 365 d | signing-service | quorum/ceremony approved a WARM/COLD request |
| `ledger.posting.recorded` | 12 | `accountId` | **−1 (compacted/long)** | ledger-core | outbox CDC of every committed transaction → lake |
| `platform.dlq` | 6 | `originalTopic` | 14 d | any consumer | poison messages parked after max retries |

Retention is a deliberate contract, not a default: high-volume/low-value
(`block.observed` 6 h) vs replay/reconciliation windows (deposits/withdrawals 30 d)
vs incident- and compliance-grade facts (`reorg.detected` 90 d, `approval.granted`
365 d) vs the immutable CDC feed (`ledger.posting.recorded`, `-1` = long-lived).

## Topic flow

```mermaid
flowchart LR
  subgraph producers
    IDX[chain-indexer]
    ORCH[crypto-orchestrator]
    SIGN[signing-service]
    LED[ledger-core]
    API[Banking API]
  end

  IDX --> T1[chain.block.observed]
  IDX --> T2[chain.deposit.detected]
  IDX --> T3[chain.deposit.confirmed]
  IDX --> T4[chain.reorg.detected]
  API --> T5[withdrawal.requested]
  ORCH --> T6[withdrawal.signed]
  ORCH --> T7[withdrawal.broadcast]
  IDX --> T8[withdrawal.confirmed]
  IDX --> T9[withdrawal.failed]
  SIGN --> T10[signing.approval.granted]
  LED --> T11[ledger.posting.recorded]

  T2 & T3 & T4 & T5 & T8 & T9 & T10 --> ORCH
  T7 --> IDX
  T11 --> LAKE[(Data lake)]
  T1 --> OBS[(Lag / liveness)]

  ORCH -. on max retries .-> DLQ[platform.dlq]
  IDX  -. on max retries .-> DLQ
```

## The envelope

Every message on every topic is wrapped in one shared `Envelope` (`envelope.ts`) so
infra concerns are uniform regardless of payload:

| Field | Type | Why it exists |
|---|---|---|
| `eventId` | ULID | unique message id |
| `eventType` | string | e.g. `chain.deposit.confirmed`; discriminates the union |
| `schemaVersion` | int > 0 | evolve payloads without a stop-the-world migration |
| `occurredAt` | ISO datetime | when the fact became true (≠ when published) |
| `producedAt` | ISO datetime | when this message was emitted |
| `producer` | string | service + instance, for forensics |
| `traceId` | string | threads one user action across gRPC (sync) and Kafka (async) |
| `idempotencyKey` | string | **the dedup anchor** — every state-mutating consumer upserts on this |
| `partitionKey` | string | surfaced explicitly; ordering is per-partition, never round-robin |

Every producer validates the payload (zod) **before** publish and every consumer
validates **after** fetch (`AnyEvent` is a discriminated union on `eventType`). A
`Money` is always `{asset, units (string, /^-?\d+$/), scale}` — never a JS number,
because 1e18 wei overflows float64 (ADR-`0005`).

## Ordering & partitioning

**Per-partition ordering is the only ordering** (overview convention #4). Topics are
keyed by the entity whose order matters:

- **`userId`** for deposit/withdrawal facts → a single user's deposit and withdrawal
  saga is processed **serially on one partition**, so the orchestrator never races a
  reserve against a commit for the same user.
- **`chain`** for `block.observed`/`reorg.detected` → per-chain order is exactly what
  the reorg rollback relies on (the rewind must see blocks in sequence).
- **`accountId`** for `ledger.posting.recorded` → the lake sees an account's history
  in commit order.
- **`approvalId`** for `signing.approval.granted` → ordered per approval.

Partition counts (24 for the hot saga topics, 12/6 for lower-cardinality streams) set
the **maximum consumer parallelism**; choose the key cardinality (users) far above
partition count so load spreads evenly.

## At-least-once + idempotency (exactly-once *effect*)

Kafka delivers **at-least-once**; we never assume exactly-once delivery. Instead we
make every effect **idempotent on a deterministic key**, achieving exactly-once
*effect* without distributed transactions:

```mermaid
flowchart TD
  M[message fetched] --> V[validate envelope+payload]
  V --> K[derive/read idempotencyKey]
  K --> D{seen this key before?<br/>ledger UNIQUE idx / saga status / dedup store}
  D -- yes --> NO[no-op · ack · idempotent_replay]
  D -- no --> E[execute effect exactly once]
  E --> P[persist progress under the key]
  P --> A[commit offset]
```

- **Deterministic keys from the triggering fact.** Chain events:
  `(chain, txHash, logIndex|vout)`. Saga commands: `withdrawal:<id>:reserve|sign`,
  reservation `<rsv>:commit|release`. A replay of the same fact carries the same key.
- **Ledger** enforces it with a UNIQUE index on `idempotency_key`; replay returns the
  original `transaction_id` with `idempotent_replay=true`. Same key, *different*
  payload → `ALREADY_EXISTS` (a content fingerprint catches it — a bug/attack, not a
  replay).
- **Signer** caches the first signature on `idempotency_key`; a replay returns the
  *same* signature, never a second one at a new nonce (which would be a double-spend).
- **Orchestrator** uses durable saga `status` + terminal-status guards so redelivered
  `confirmed`/`failed`/`approval.granted` short-circuit.
- **Offsets are committed only after the effect is persisted**, so a crash re-delivers
  rather than loses — and re-delivery is safe by the above.

## Transactional outbox (ledger CDC)

The ledger must publish `ledger.posting.recorded` for **exactly the transactions it
committed** — no more (a ghost posting in the lake), no fewer (a lost one). A naive
"commit DB then publish to Kafka" has a dual-write gap. We use the **transactional
outbox**:

```mermaid
sequenceDiagram
  autonumber
  participant App as ledger-core
  participant DB as PostgreSQL
  participant CDC as outbox relay
  participant K as Kafka (ledger.posting.recorded)

  App->>DB: BEGIN
  App->>DB: INSERT postings (balanced, immutable)
  App->>DB: INSERT outbox row (same tx)
  App->>DB: COMMIT
  Note over DB: postings + outbox row are atomic
  CDC->>DB: poll/logical-decode unsent outbox rows
  CDC->>K: publish event (keyed by accountId)
  K-->>CDC: ack
  CDC->>DB: mark outbox row sent
```

The outbox row is written **inside the same ACID transaction** as the postings, so
the event exists iff the money moved. A relay (poller or Postgres logical replication
/ Debezium) drains the outbox to Kafka at-least-once; downstream dedups on
`transactionId`. This is the single bridge from the synchronous ledger to the
asynchronous lake.

## Consumer groups & lag

Each logical consumer is a **consumer group**; partitions are balanced across its
instances, so parallelism scales up to the partition count. Key groups:

| Group | Subscribes | Scaling unit |
|---|---|---|
| `orchestrator-sagas` | deposit/withdrawal/reorg/approval facts | ≤ 24 instances (saga topics' partitions) |
| `indexer-withdrawal-watcher` | `withdrawal.broadcast` | ≤ 24 |
| `lake-cdc-sink` | `ledger.posting.recorded` | ≤ 12 |
| `observability` | `chain.block.observed` | ≤ 12 |

**Lag is the primary health signal.** We alert on consumer-group lag (messages
behind) and on indexer head-lag derived from `chain.block.observed`. Sustained lag on
`orchestrator-sagas` means withdrawals are slowing — page before the customer notices.

## Retries, DLQ & replay

```mermaid
flowchart TD
  C[consumer handles message] --> OK{success?}
  OK -- yes --> ACK[commit offset]
  OK -- no --> RT{transient?<br/>e.g. gRPC unavailable}
  RT -- yes --> BO[retry w/ backoff + jitter<br/>bounded attempts] --> C
  RT -- no --> POI{poison?<br/>schema/validation/permanent}
  POI -- yes --> DLQ[platform.dlq<br/>keyed by originalTopic + failure context]
  BO -- attempts exhausted --> DLQ
  DLQ --> INV[operator triage] --> REPLAY[fix + replay to source topic]
```

- **Transient failures** (downstream gRPC `UNAVAILABLE`, Redis blip) → bounded retry
  with exponential backoff + jitter; ordering within the partition is preserved
  because we don't advance the offset past a failing message.
- **Poison messages** (validation failure, permanent policy reject, exhausted
  retries) → `platform.dlq`, keyed by `originalTopic`, carrying the failure context
  for forensics, retained 14 d.
- **Replay** is first-class: the 30 d/90 d/long retentions exist precisely so we can
  re-consume a window after a bug fix. Because every effect is idempotent, replay is
  safe — already-applied effects no-op. Reconciliation and the data lake both rely on
  this.

## Schema evolution / versioning

`schemaVersion` (int, monotonically increasing) lets producers evolve payloads
without a stop-the-world migration (ADR-`0007`):

- **Additive, backward-compatible** changes (new optional field) keep the version;
  old consumers ignore the field, new consumers default it.
- **Breaking** changes get a **new version**; we **never reuse a version** for a
  breaking change. Producers may dual-write old+new during migration; consumers
  branch on `schemaVersion`.
- The `Money` shape (`{asset, units, scale}`) is a frozen, cross-language contract —
  it does not change shape; new precision is expressed via `scale`, not a new type.
- zod schemas in `events/schemas.ts` are the executable contract; CI fails a breaking
  change that doesn't bump the version.

## Cross-links

- The flows these events drive → [`02-business-processes.md`](02-business-processes.md)
- Event objects (ChainEvent, Saga) → [`03-business-objects.md`](03-business-objects.md)
- Producers/consumers per service → [`04-microservices.md`](04-microservices.md)
- Where the CDC feed lands → [`06-data-lake.md`](06-data-lake.md)
- ADRs: `0005-double-entry-ledger-postgres.md`, `0007-idempotency-and-exactly-once.md`
