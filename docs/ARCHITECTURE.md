# Crypto Rails — Architecture

> A complete, self-contained description of the platform: what it is, the
> building blocks it is made of, the decisions behind it and what each one cost,
> and where it should go next. For the deep dives this document links to the
> focused notes under [`docs/architecture/`](architecture/) and the decision
> records under [`docs/adr/`](adr/); for the rendered system diagram see
> [`docs/diagrams/system-architecture.md`](diagrams/system-architecture.md).

---

## Table of contents

1. [What this is](#1-what-this-is)
2. [The core problem](#2-the-core-problem)
3. [Guiding principles](#3-guiding-principles)
4. [System overview](#4-system-overview)
5. [Building blocks](#5-building-blocks)
   - [5.1 ledger-core (Go)](#51-ledger-core--go)
   - [5.2 crypto-orchestrator (TS)](#52-crypto-orchestrator--ts)
   - [5.3 chain-indexer (TS)](#53-chain-indexer--ts)
   - [5.4 signing-service (TS)](#54-signing-service--ts)
   - [5.5 wallet (TS)](#55-wallet--ts)
   - [5.6 node-gateway (TS)](#56-node-gateway--ts)
   - [5.7 gas-oracle (TS)](#57-gas-oracle--ts)
   - [5.8 Infrastructure & contracts](#58-infrastructure--contracts)
6. [The contracts: how the pieces talk](#6-the-contracts-how-the-pieces-talk)
7. [Core flows](#7-core-flows)
8. [Data model](#8-data-model)
9. [Security & custody](#9-security--custody)
10. [Architecture decisions & trade-offs](#10-architecture-decisions--trade-offs)
11. [Known limitations & showcase shortcuts](#11-known-limitations--showcase-shortcuts)
12. [Roadmap: features & improvements](#12-roadmap-features--improvements)
13. [Appendix: ports, env, and how to run it](#13-appendix-ports-env-and-how-to-run-it)

---

## 1. What this is

Crypto Rails is the orchestration layer a modern bank needs to let customers
**hold, receive, and send crypto** safely and at scale, while keeping a single,
authoritative, auditable record of value. It sits at the intersection of three
worlds:

- a **fiat core-banking ledger** that is synchronous and strongly consistent;
- **crypto rails and blockchains** that are asynchronous and only
  probabilistically final;
- **custody and key management** that must be isolated, policy-governed, and
  impossible to bypass.

It is a polyglot system — **Go** for the value-of-record ledger, **TypeScript**
for the high-throughput async services, **Solidity** for the on-chain pieces —
glued by an **event backbone** (Kafka API) and **strict gRPC/Protobuf
contracts**. It is fully runnable: a single command brings up a local EVM devnet
and drives a real deposit and a real signed withdrawal end to end.

## 2. The core problem

Banking and blockchains have opposite consistency models, and the entire design
falls out of reconciling them.

| | Fiat core (banking) | Blockchain |
|---|---|---|
| Consistency | Strong, ACID | Eventual, probabilistic |
| "Done" means | Transaction committed | Enough confirmations (and even then, reorg-revocable) |
| Latency | Milliseconds | Seconds to tens of minutes |
| Ordering | Total within an account | Per-block, re-orderable on reorg |
| Failure mode | Rollback | Dropped / replaced / orphaned transactions |

If you let the blockchain's uncertainty leak into the ledger, balances become
wrong; if you make the ledger wait for blockchain certainty before doing
anything, the product is unusable. Crypto Rails resolves this with one rule and
a two-phase discipline around it.

**The rule:** the **ledger is the source of truth for *value*; the chain is the
source of truth for *facts*.** Facts flow chain → indexer → orchestrator →
ledger; value never moves on a single unconfirmed signal.

## 3. Guiding principles

These are binding across the codebase; every service upholds them.

1. **Money is never a float.** Value is an integer of minor units plus an asset
   and a scale (`{asset, units, scale}`). 1 ETH is the string `"1000000000000000000"`
   at scale 18 — it overflows both `int64` and IEEE-754 `float64`, so it is never
   a number. Enforced in the Protobuf `Money`, the Go `money` type, and the
   TypeScript event schemas. ([ADR-0005](adr/0005-double-entry-ledger-postgres.md))
2. **At-least-once everywhere.** The event backbone delivers at least once, so
   every state mutation is **idempotent on a key derived deterministically from
   the triggering fact** (e.g. `chain:txHash:logIndex`). Replays are no-ops, not
   double-spends. ([ADR-0007](adr/0007-idempotency-and-exactly-once.md))
3. **Events are past-tense facts; commands are gRPC.** Topics carry things that
   already happened (`chain.deposit.confirmed`); imperatives ("post this
   transaction") ride request/reply gRPC or a single-owner `*.requested` topic.
4. **Per-partition ordering is the only ordering.** Topics are keyed by the
   entity whose order matters — usually `userId` — because Kafka guarantees order
   only within a partition.
5. **The signer owns keys *and* policy.** No other service can produce a
   signature or relax a limit. Compromising the orchestration layer does not
   yield the ability to withdraw. ([ADR-0011](adr/0011-signing-policy-and-failsafes.md))
6. **Finality is per-asset configuration, not a constant.** Each chain has a
   different reorg-risk curve, so the confirmation depth before funds become
   spendable is tuned per asset. ([ADR-0006](adr/0006-reorg-and-finality-handling.md))
7. **Append-only at the core.** The ledger never updates or deletes a posting;
   corrections are compensating transactions. History is the audit trail.

## 4. System overview

```mermaid
flowchart LR
  subgraph chains["Blockchains"]
    EVM[(EVM: ETH/BSC/Polygon)]
    UTXO[(UTXO: BTC/LTC)]
  end
  NG[node-gateway<br/>self-host + provider failover]
  subgraph async["Async world · TypeScript"]
    IDX[chain-indexer]
    ORCH[crypto-orchestrator<br/>sagas]
    GAS[gas-oracle]
    WAL[wallet]
  end
  SIGN[signing-service<br/>MPC · HSM · policy]
  LED[ledger-core<br/>double-entry ACID · Go]
  BUS{{Kafka backbone}}
  PG[(PostgreSQL)]
  RD[(Redis)]
  LAKE[(Data lake)]

  EVM & UTXO <--> NG --> IDX
  IDX -- deposits / reorgs --> BUS --> ORCH
  ORCH -- gRPC --> LED
  ORCH -- gRPC --> SIGN
  ORCH -- HTTP --> GAS
  IDX <--> WAL
  SIGN -- signed tx --> NG
  LED --> PG
  IDX <--> RD
  LED -- outbox CDC --> BUS -- ledger.posting.recorded --> LAKE
```

The shape is "outside-in": untrusted chains on the left, mediated by the RPC
layer, observed by the async services, which orchestrate against the isolated
custody boundary and the Go ledger on the right. The full, every-component
diagram (with the edge-type legend) is in
[`docs/diagrams/system-architecture.md`](diagrams/system-architecture.md).

## 5. Building blocks

Seven services, three data stores, one backbone, and a set of on-chain
contracts. Each service is small, single-purpose, and owns its data.

### 5.1 ledger-core — Go

**The synchronous, immutable, double-entry ledger — the source of truth for
value.** Written in Go because it is the one component that must never be wrong,
never lose a write, and never drift; the Go core-banking team owns it.

- **Double-entry invariant.** Every transaction is a set of postings that must
  net to zero per asset. Enforced twice — in the service and again as a deferred
  Postgres constraint trigger — because that invariant is the difference between
  a ledger and a spreadsheet.
- **Balances are derived, never stored.** `available`, `reserved`, and
  `pending_incoming` are computed by summing the immutable journal, so they
  cannot drift from the postings that produced them.
- **Idempotent writes.** `PostTransaction` deduplicates on an idempotency key, so
  an at-least-once redelivery returns the original transaction instead of
  double-posting.
- **Two-phase value movement for withdrawals.** `Reserve` debits the user and
  credits an in-flight account *before* anything touches the chain (so a balance
  can never be double-spent while a transaction is pending), then
  `CommitReservation` settles it on finality (with the real fee, refunding the
  over-reservation) or `ReleaseReservation` reverses it on failure.
- **System and companion accounts** (`sys:HOT:ETH`, `pending:<acct>`) are
  ledger-owned and auto-provisioned on first reference; user wallets
  (`acct:<user>:<asset>`) are provisioned deterministically at onboarding.
- **Transactional outbox** streams every committed posting to the data lake as
  `ledger.posting.recorded`, giving analytics a faithful, append-only copy
  without querying the hot ledger.

Detail: [`docs/architecture/03-business-objects.md`](architecture/03-business-objects.md),
[ADR-0005](adr/0005-double-entry-ledger-postgres.md).

### 5.2 crypto-orchestrator — TS

**The high-throughput saga engine that bridges the async event world to the
synchronous ledger and signer.** This is the heart of the "orchestration layer".

- **Deposit saga.** Consumes `chain.deposit.detected` → credits `pending_incoming`
  in the ledger; consumes `chain.deposit.confirmed` → sweeps pending into
  spendable. Reorg-aware: a `chain.reorg.detected` reverses affected pending
  credits with compensating transactions.
- **Withdrawal saga.** A persisted state machine (`requested → reserved →
  signed → broadcast → confirmed`, with `awaiting_approval`/`failed` branches).
  Each step is idempotent and the next step is a **pure function of the persisted
  state**, so after a crash the saga reloads its row and resumes exactly where it
  left off. Compensations (release the reservation, emit `withdrawal.failed`)
  fire on gas spikes, policy rejection, or broadcast failure.
- **Real EVM transaction construction.** Builds an EIP-1559 transaction (viem),
  derives the single keccak256 sighash, sends it to the signer, and assembles the
  broadcastable signed transaction from the returned signature.
- **Transaction batching** aggregates outbound transfers within a window to
  control gas and throughput under load, with backpressure. ([ADR-0009](adr/0009-transaction-batching-and-throughput.md))

Detail: [`docs/architecture/04-microservices.md`](architecture/04-microservices.md).

### 5.3 chain-indexer — TS

**The reorg-safe ingestion engine for EVM and UTXO chains.** It turns raw chain
state into the canonical facts the rest of the platform consumes.

- **Block-by-block indexing** with a Redis-backed cursor and a per-chain finality
  table (ETH 12, BSC 15, Polygon 128, BTC 3, LTC 6 — each a deliberate
  risk-adjusted choice, not folklore).
- **Reorg detection** via a ring buffer of recent block hashes: when a new block's
  parent does not match the stored hash, the indexer walks back to the common
  ancestor, emits `chain.reorg.detected` with the orphaned transactions, and
  rewinds the cursor.
- **Two-phase deposits:** `detected` at one confirmation (so the user sees pending
  funds immediately) and `confirmed` at finality (so funds become spendable only
  when a reorg is implausible).
- **Withdrawal confirmation:** consumes `withdrawal.broadcast`, tracks the
  transaction, and emits `withdrawal.confirmed` (with the real network fee from
  the receipt) at finality, or `withdrawal.failed` on drop/replace/revert.
- A common `ChainAdapter` interface with EVM (viem) and UTXO (JSON-RPC)
  implementations keeps the core chain-agnostic and unit-testable.

Detail: [ADR-0006](adr/0006-reorg-and-finality-handling.md).

### 5.4 signing-service — TS

**The custody boundary — the only component permitted to produce a signature over
custodied value.** Deliberately isolated (its own network segment, deploy
cadence, and on-call) so a compromise of orchestration cannot mint withdrawals.

- **Hot / warm / cold tiers.** Routing by amount and asset: HOT (online MPC, fully
  automated within caps), WARM (online MPC + an approver quorum), COLD (air-gapped
  HSM, manual ceremony). The signer **recomputes the required tier and refuses a
  downgrade**, so orchestration cannot push a large transfer through the
  low-blast-radius key.
- **Custody backends** behind a `Signer` interface: an MPC signer that
  Shamir-splits the key into *t-of-n* shares across simulated nodes, and an HSM
  signer modelled on a PKCS#11 device. EVM signatures are **genuine, recoverable
  secp256k1** so they verify on-chain.
- **Policy-as-data engine** enforcing, in order: per-transaction cap, daily
  velocity, destination allowlist, dual-control quorum, a fat-finger guard
  (absolute bound + outlier detection), and a gas-spike guard. Each rejection
  carries a precise machine-readable reason.
- **Fail-safes:** idempotent signing (a replayed key returns the same signature,
  never re-signs at a new nonce), anti-replay payload fingerprinting, and a global
  kill-switch.
- **Async approval workflow** for WARM/COLD: a request returns an `approval_id`;
  on quorum it emits `signing.approval.granted` and completes the signature.

Detail: [`docs/architecture/08-security-wallets.md`](architecture/08-security-wallets.md),
[ADR-0003](adr/0003-mpc-vs-hsm.md), [ADR-0011](adr/0011-signing-policy-and-failsafes.md).

### 5.5 wallet — TS

**Address lifecycle — holds no private keys.** Derives per-user deposit
addresses from an extended *public* key (xpub/zpub) using BIP44 paths, and serves
the **address → user** reverse lookup the indexer hits on every inbound transfer.
Receive-address derivation needs no secret, which keeps this service out of the
custody blast radius. Idempotent: a user gets one deposit address per
`(chain, asset)`.

### 5.6 node-gateway — TS

**RPC abstraction delivering high uptime by tiering self-hosted nodes ahead of
managed providers** (Infura / Alchemy / QuickNode). Per chain it maintains an
ordered provider pool with health state, latency EWMA, and error rate; a circuit
breaker per endpoint; request hedging for reads; per-provider rate limiting; and
a **consistency guard** that compares head heights across providers (using the
median) and quarantines a lagging or forked outlier. Everything else talks to one
endpoint and never to a chain directly.

Detail: [`docs/architecture/07-node-infrastructure.md`](architecture/07-node-infrastructure.md),
[ADR-0004](adr/0004-self-hosted-vs-managed-rpc.md).

### 5.7 gas-oracle — TS

**Fee estimation and UTXO management.** For EVM it maintains a rolling base-fee
window and computes EIP-1559 `maxFeePerGas`/`maxPriorityFeePerGas` at percentiles
(slow/normal/fast) with a surge cap. For UTXO it runs branch-and-bound coin
selection (with a knapsack fallback), computing the fee from input/output vbytes
at a sat/vByte rate, handling change and dust. Pulls live data through
node-gateway, caches in Redis.

### 5.8 Infrastructure & contracts

- **Event backbone** — Redpanda locally, AWS MSK in production; the same Kafka
  API either way. Topic names, partitioning, and retention are codified in a
  single registry, because they *are* the ordering and replay contract.
  ([`docs/architecture/05-event-processing.md`](architecture/05-event-processing.md))
- **PostgreSQL** — the immutable ledger: append-only journal, an idempotency
  unique index, the per-asset balanced invariant as a deferred constraint
  trigger, immutability triggers, and a transactional outbox for CDC.
- **Redis** — hot state: address→user cache, nonces, confirmation cursors,
  velocity counters, and persisted saga state. ([ADR-0010](adr/0010-redis-state-and-caching.md))
- **Data lake** — a bronze/silver/gold lakehouse fed by the ledger outbox and the
  Kafka topics, for reconciliation, regulatory reporting, risk, P&L, and fraud
  baselining. ([`docs/architecture/06-data-lake.md`](architecture/06-data-lake.md))
- **Solidity contracts** — a reference ERC-20 (with EIP-2612 permit), a reference
  ERC-721, a CREATE2 **deposit forwarder** + factory (the on-chain half of deposit
  custody), and a **batch disburser** (`onlyHotWallet`, per-call cap) matching the
  orchestrator's batching.

## 6. The contracts: how the pieces talk

Two contract surfaces, one for each consistency world.

**Synchronous — gRPC / Protobuf.** The cross-team API surface lives in
[`proto/`](../proto) and is governed by `buf` (lint + breaking-change checks), so
a change that would break a consumer fails CI rather than production. Three
services define contracts: `LedgerService` (post/reserve/commit/release/balance),
`SigningService` (sign/request-approval/policy), and `WalletService` (derive/
resolve). Money crosses as `{asset, units, scale}`; bytes cross as base64.
([ADR-0008](adr/0008-grpc-protobuf-contracts.md))

> In this repository the gRPC transports are exposed as JSON-over-HTTP shims so
> the whole stack builds and runs with no codegen toolchain and no network; the
> wire *shapes* are identical to the proto messages, and swapping to a generated
> gRPC server/client is mechanical. The shims are clearly marked in code.

**Asynchronous — the event registry.** Every message rides a shared envelope
(`eventId`, `eventType`, `schemaVersion`, timestamps, `traceId`, `idempotencyKey`,
`partitionKey`) wrapping a validated payload. Producers validate before publish
and consumers re-validate after fetch — defence in depth. The topic registry
(`packages/events/src/topics.ts`) is the single source of truth for names,
partition counts, partition keys, and retention.

Key topics: `chain.deposit.detected/confirmed`, `chain.reorg.detected`,
`withdrawal.requested/signed/broadcast/confirmed/failed`,
`signing.approval.granted`, `ledger.posting.recorded`, and a `platform.dlq`
dead-letter topic.

## 7. Core flows

### Deposit (chain → ledger)

```mermaid
sequenceDiagram
  participant C as Chain
  participant IDX as chain-indexer
  participant K as Kafka
  participant ORCH as orchestrator
  participant LED as ledger-core
  C->>IDX: new block (via node-gateway)
  IDX->>IDX: match outputs to deposit addresses (Redis/wallet)
  IDX->>K: chain.deposit.detected
  K->>ORCH: detected
  ORCH->>LED: PostTransaction (credit pending_incoming) [idempotent]
  Note over IDX: confirmations accrue
  IDX->>K: chain.deposit.confirmed (>= finality)
  K->>ORCH: confirmed
  ORCH->>LED: PostTransaction (pending_incoming → available) [idempotent]
```

### Withdrawal (ledger → chain, two-phase saga)

```mermaid
sequenceDiagram
  participant API as Banking API
  participant K as Kafka
  participant ORCH as orchestrator
  participant LED as ledger-core
  participant GAS as gas-oracle
  participant SIGN as signing-service
  participant NG as node-gateway
  participant IDX as chain-indexer
  API->>K: withdrawal.requested (maxNetworkFee)
  K->>ORCH: requested
  ORCH->>LED: Reserve(principal + maxNetworkFee)
  ORCH->>GAS: estimate fee / select inputs
  ORCH->>SIGN: Sign (tier by amount; policy enforced)
  SIGN-->>ORCH: signature (or async approval for warm/cold)
  ORCH->>NG: broadcast signed tx
  ORCH->>K: withdrawal.broadcast
  IDX->>K: withdrawal.confirmed (>= finality)
  K->>ORCH: confirmed
  ORCH->>LED: CommitReservation(actualFee, txHash)
  Note over ORCH,LED: on drop/replace/revert → ReleaseReservation
```

The remaining processes — reorg recovery, the warm/cold approval ceremony,
end-of-day reconciliation, and staking — are detailed with diagrams in
[`docs/architecture/02-business-processes.md`](architecture/02-business-processes.md).

## 8. Data model

The ubiquitous language the whole organisation shares. Full definitions,
invariants, and lifecycles are in
[`docs/architecture/03-business-objects.md`](architecture/03-business-objects.md);
the essentials:

- **Account** — a balance bucket with a type (user wallet, omnibus hot/cold, fee
  income, network fee, in-flight, suspense), an owner, an asset, and a scale.
- **Transaction / Posting** — a transaction is a set of postings; postings net to
  zero per asset; both are append-only.
- **Reservation** — the in-flight state of a two-phase withdrawal.
- **Address** — a derived deposit address mapped to a user; the indexer's
  attribution key.
- **WithdrawalSaga** — the persisted state machine and its compensations.
- **SigningRequest / Approval / Policy** — the custody decision objects.
- **ChainEvent** — the canonical fact emitted from observed chain state.

## 9. Security & custody

Security is structural, not bolted on. The custody boundary is deliberately
small: only `signing-service` touches keys, and it owns policy, so the attack
surface for "mint an unauthorised withdrawal" is one isolated service rather than
the whole platform.

- **Tiered custody.** Most value sits cold; a bounded float is warm; only small,
  rate-limited amounts are hot and automated. Blast radius scales down with
  automation.
- **Separation of duties.** Orchestration expresses *intent*; the signer decides
  *authorisation*; the ledger records *settlement*. No single service spans all
  three.
- **Defence in depth on withdrawals.** Reserve-before-sign (no double-spend),
  policy chain (caps/velocity/allowlist/dual-control/fat-finger/gas-spike),
  anti-replay binding of a signature to one payload, and a kill-switch.
- **On-chain custody pattern.** CREATE2 deposit forwarders give each user a
  deterministic receive address whose funds auto-sweep to the omnibus hot wallet;
  the batch disburser enforces `onlyHotWallet` and a per-call cap on-chain.
- **Threat model** (who can do what if compromised, and what stops them) is
  tabulated in [`docs/architecture/08-security-wallets.md`](architecture/08-security-wallets.md).

## 10. Architecture decisions & trade-offs

Every significant decision is recorded as an ADR with the alternatives weighed.
The table below is the executive summary — the decision, and **what it cost**.

| # | Decision | Chosen because | Trade-off accepted |
|---|---|---|---|
| [0001](adr/0001-event-driven-architecture.md) | Event-driven backbone (Kafka/MSK) bridges sync ↔ async | Decouples the synchronous ledger from blockchain latency; replayable log; per-partition ordering | Eventual consistency between chain and ledger; operational weight of a log platform; debugging spans two paradigms |
| [0002](adr/0002-custodial-vs-noncustodial.md) | Custodial omnibus + internal ledger (non-custodial later) | Best UX, instant internal transfers, recoverable, fits licensing | We hold customer funds → regulatory burden, the custody honeypot, and full liability for key security |
| [0003](adr/0003-mpc-vs-hsm.md) | Tiered MPC (hot/warm) + HSM (cold) | MPC removes the single-key single-point-of-failure online; HSM gives audited offline assurance | Two key-management systems to operate; MPC protocol complexity; ceremony overhead for cold |
| [0004](adr/0004-self-hosted-vs-managed-rpc.md) | Self-hosted nodes first, managed providers as failover | Control, cost at scale, and no single external dependency for uptime | Running nodes is real ops (sync, storage, upgrades, reorg handling on our side) |
| [0005](adr/0005-double-entry-ledger-postgres.md) | Immutable double-entry ledger on PostgreSQL; integer minor units | ACID, auditable, balances cannot drift, decades of operational maturity | A single relational store is a scaling focus; integer-money discipline must be enforced everywhere |
| [0006](adr/0006-reorg-and-finality-handling.md) | Per-asset finality + detected/confirmed two-phase + compensating rollback | Users see funds fast without crediting spendable value before a reorg is implausible | More states and events to manage; a reorg deeper than the configured depth is an accepted, alarmed edge case |
| [0007](adr/0007-idempotency-and-exactly-once.md) | At-least-once + idempotent effects + transactional outbox | Exactly-once *effect* without the fragility of broker exactly-once delivery | Every consumer must be written idempotent; dedup keys must be designed, not assumed |
| [0008](adr/0008-grpc-protobuf-contracts.md) | gRPC/Protobuf contracts with `buf` governance | Strongly typed cross-language (Go ↔ TS) contracts; breaking changes blocked in CI | Codegen toolchain; less human-pokeable than REST during exploration |
| [0009](adr/0009-transaction-batching-and-throughput.md) | Batch outbound transactions (multicall / batched UTXO) | Throughput and gas efficiency under load | Added latency for batched items; batch-failure semantics to reason about |
| [0010](adr/0010-redis-state-and-caching.md) | Redis for hot state (addresses, nonces, saga, velocity) | Sub-millisecond hot-path reads at high RPS | Durability rule required: nothing whose loss corrupts value may live *only* in Redis |
| [0011](adr/0011-signing-policy-and-failsafes.md) | Policy-as-data + ordered fail-safe chain; signer owns keys & policy | Tunable without redeploy; separation of duties; small blast radius | Policy is itself a security-critical artifact to sign, version, and audit |
| [0012](adr/0012-monorepo-and-polyglot-tooling.md) | Polyglot monorepo (Go + TS + Solidity) | Atomic cross-cutting changes; shared contracts in one place | One repo must host several toolchains and CI matrices |

### The two trade-offs that shape everything

- **Eventual consistency, made safe.** Because the chain is asynchronous, the
  ledger and the chain are never instantaneously in agreement; the two-phase
  deposit/withdrawal discipline plus reconciliation make this *safe* rather than
  *invisible*. The cost is conceptual: every flow has an in-flight state, and
  operators must understand it.
- **Custodial liability.** Choosing custody buys the best product but concentrates
  risk. Everything in [§9](#9-security--custody) exists to earn that choice.

## 11. Known limitations & showcase shortcuts

Stated plainly, because an honest architecture document names what is *not* yet
production-grade.

- **Transports are HTTP/JSON shims, not real gRPC.** Shapes match the proto; the
  generated gRPC servers/clients (and mTLS between services) are the production
  form.
- **MPC is illustrative.** The share-splitting and *t-of-n* threshold math are
  genuine and the secp256k1 signatures are real and recoverable, but the signing
  ceremony reconstructs the scalar in-process rather than running a full
  interactive MPC protocol (GG20/CMP/DKLs) with no key ever assembled. A real
  HSM/MPC cluster is the production form.
- **The live runnable path is EVM.** The deposit/withdrawal demo runs on a local
  Ethereum devnet; UTXO is covered by unit tests (reorg, coin selection) but is
  not yet wired into the live flow.
- **Some hot state is single-instance / in-memory** in the local build (e.g. the
  withdrawal confirmer's tracking set, the wallet address store). Production
  swaps in the Redis/Postgres-backed implementations that already sit behind the
  same interfaces.
- **Devnet conveniences** (clearly marked): finality is lowered to 2
  confirmations so the demo completes in seconds, and the hot key is seeded from
  the devnet's funded account so withdrawals broadcast. Production sets neither.

## 12. Roadmap: features & improvements

Grouped by theme and roughly ordered by leverage. None of these change the
architecture; they harden, broaden, and operationalise it.

### A. Productionise the boundaries
- **Real gRPC + mTLS.** Generate `connect-es`/`grpc-go` stubs from the protos,
  replace the JSON shims, and require mutual TLS + per-service identity between
  services. Keep `buf` breaking-change checks gating CI.
- **Real MPC / HSM.** Integrate a production threshold-signature library or
  managed MPC, and a PKCS#11 / cloud-KMS-backed HSM for cold. Keep the existing
  `Signer` interface so nothing above it moves.
- **Schema registry.** Back the event envelope with a registry (Protobuf/Avro)
  and enforce forward/backward compatibility at publish time, not just in code.

### B. Correctness & resilience
- **Exactly-once effect, end to end.** Pair the existing outbox with CDC
  (Debezium) into Kafka and the lake; add a dedicated dedup store for consumers
  where the natural idempotency key is awkward.
- **Withdrawal reorg handling.** Today the indexer confirms or drops; add
  handling for a *confirmed* withdrawal that is later orphaned (re-broadcast or
  re-open the saga).
- **Stuck-transaction management.** Nonce management for the omnibus hot account,
  fee-bumping (RBF / EIP-1559 replacement), and cancel transactions for
  withdrawals stuck below the gas market.
- **Durable everything on the hot path.** Move the confirmer/tracking state and
  the wallet store onto Redis (AOF) + Postgres; add DLQ replay tooling.
- **Chaos & load testing in CI.** Promote the end-to-end demo to an integration
  gate; add provider-failover and reorg-injection chaos tests and a `k6`/`vegeta`
  load profile against the indexer and balance-read paths.

### C. Scale & performance
- **Read replicas + a connection pooler** (PgBouncer) for balance reads; consider
  a read-optimised balance projection if `SUM`-over-journal becomes a hot path.
- **Partition and shard tuning** keyed by `userId`, with autoscaling consumer
  groups and explicit backpressure budgets.
- **Streaming ingestion.** Replace block polling with WebSocket/`eth_subscribe`
  (and `getblocknotify` for UTXO) where the provider supports it, falling back to
  polling — lower latency and load.
- **Worker threads for crypto** in the Node services so signature
  assembly/verification never blocks the event loop under load.

### D. Product surface
- **ERC-20 / token deposits & withdrawals** through the batch disburser and
  multicall, with per-token decimals respected in the `scale` field.
- **More chains:** EVM L2s (Arbitrum, Optimism, Base) reuse the EVM adapter; a
  non-EVM chain (Solana) exercises the adapter abstraction; **live UTXO**
  (bitcoind regtest, PSBT signing) closes the UTXO gap.
- **Automated deposit sweeping** from CREATE2 forwarders to the omnibus, with
  gas-funding for token sweeps.
- **Internal transfers & swaps.** Crypto↔fiat FX and on-platform transfers are
  pure ledger postings — instant, free, and never touch a chain.
- **Staking & yield** as first-class ledger-backed positions.
- **Account abstraction (ERC-4337)** for sponsored gas and richer withdrawal
  policies on-chain.

### E. Compliance & risk
- **Travel Rule** (e.g. TRP/IVMS-101) messaging on withdrawals to VASPs.
- **KYT / screening** — sanctions and risk scoring on deposit addresses and
  withdrawal destinations (Chainalysis/TRM), feeding the signing policy.
- **Fraud baselining** — train the fat-finger/anomaly detector on the data lake
  history rather than static bounds.

### F. Observability & operations
- **Distributed tracing** (OpenTelemetry) threading `traceId` across the
  synchronous and asynchronous halves, so a deposit is one trace end to end.
- **SLOs & dashboards** — consumer lag, RPS, provider health, reorg frequency,
  reservation age, hot-wallet float — with alerting.
- **Key-ceremony runbooks** and treasury automation (hot/cold rebalancing to keep
  the float within target bounds).
- **Multi-region & DR.** The ledger is the recovery anchor: rebuild hot state from
  the chain + the outbox; document RPO/RTO and rehearse restore.

## 13. Appendix: ports, env, and how to run it

| Service | Port | Transport |
|---|---|---|
| ledger-core | 50051 | gRPC (HTTP/JSON shim locally) |
| signing-service | 50052 | gRPC (HTTP/JSON shim locally) + Kafka |
| wallet | 50054 | gRPC (HTTP/JSON shim locally) |
| node-gateway | 8081 | HTTP / JSON-RPC proxy |
| gas-oracle | 8082 | HTTP |
| crypto-orchestrator | — | Kafka consumer/producer |
| chain-indexer | — | Kafka producer + RPC client |

Run the whole thing:

```bash
npm install          # deps for the demo driver
make up              # anvil devnet + Redpanda + Postgres + Redis + all 8 services
make demo            # a real on-chain deposit + a real signed withdrawal
make logs            # tail everything   ·   make down to tear it all down
```

`make demo` provisions a user, derives a deposit address, sends a real 1 ETH
deposit on the devnet, watches the indexer credit the ledger, requests a 0.4 ETH
withdrawal, and watches the saga reserve → sign → broadcast → commit — verifying
that the recipient is paid on-chain, the broadcast transaction recovers to the
omnibus hot address, and the ledger stays balanced.

---

*See also:* [`README.md`](../README.md) ·
[`docs/architecture/`](architecture/) (nine focused notes) ·
[`docs/adr/`](adr/) (twelve decision records) ·
[`docs/diagrams/system-architecture.md`](diagrams/system-architecture.md).
