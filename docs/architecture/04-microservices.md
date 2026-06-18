# 04 — Microservices

> The service catalog in depth. For each of the seven services: responsibility,
> sync/async posture, tech, scaling model, data stores, the topics it
> produces/consumes and gRPC it exposes/calls, failure modes and SLOs. The catalog,
> ports and conventions are inherited verbatim from [`00-overview.md`](00-overview.md).

## Service catalog (from 00-overview)

| Service | Lang | Sync/Async | Responsibility | Port |
|---|---|---|---|---|
| `ledger-core` | Go | sync (gRPC) | Immutable double-entry ledger; value source of truth | 50051 |
| `signing-service` | TS | sync (gRPC) + async | Key custody (MPC/HSM), policy engine, hot/warm/cold | 50052 |
| `wallet` | TS | sync (gRPC) | Address derivation (xpub), address→user resolution | 50054 |
| `crypto-orchestrator` | TS | async (Kafka) | Deposit/withdrawal sagas; events ↔ ledger gRPC | — |
| `chain-indexer` | TS | async (Kafka) | EVM+UTXO ingestion, reorgs, confirmations, dropped tx | — |
| `node-gateway` | TS | sync (HTTP/RPC) | Self-hosted node pool + provider failover | 8081 |
| `gas-oracle` | TS | sync (HTTP) | EIP-1559 fee estimation + UTXO coin selection | 8082 |

## Dependency graph

```mermaid
flowchart LR
  subgraph chains["Blockchains"]
    EVM[(EVM)]
    UTXO[(UTXO)]
  end
  NG[node-gateway :8081]
  IDX[chain-indexer]
  GAS[gas-oracle :8082]
  ORCH[crypto-orchestrator]
  SIGN[signing-service :50052]
  WAL[wallet :50054]
  LED[ledger-core :50051]
  BUS{{Kafka}}
  PG[(PostgreSQL)]
  RD[(Redis)]
  LAKE[(Data lake)]

  EVM & UTXO <--> NG
  NG --> IDX
  GAS -- HTTP eth_feeHistory --> NG
  IDX -- ResolveAddress gRPC --> WAL
  IDX -- facts --> BUS
  BUS --> ORCH
  ORCH -- Reserve/Commit/Release/Post gRPC --> LED
  ORCH -- Sign/RequestApproval gRPC --> SIGN
  ORCH -- HTTP estimate/select --> GAS
  ORCH -- broadcast HTTP --> NG
  ORCH -- facts --> BUS
  SIGN -- signing.approval.granted --> BUS
  LED -- outbox CDC ledger.posting.recorded --> BUS
  BUS --> LAKE
  LED --> PG
  IDX <--> RD
  ORCH <--> RD
  SIGN <--> RD
  WAL <--> RD
```

Direction of trust: **facts flow chain → indexer → Kafka → orchestrator; commands
flow orchestrator → ledger/signer over gRPC.** Value never moves on a single
unconfirmed signal, and only the signer can produce a signature.

---

## ledger-core (Go)

**Responsibility.** The synchronous, immutable, double-entry, ACID ledger — the
source of truth for *value*. Bridges fiat and crypto sub-ledgers identically (cents,
satoshi, wei are all integer minor units). **Posture:** synchronous gRPC only; the
one strongly-consistent component. **Tech:** Go stdlib + gRPC/protobuf; `database/sql`
+ pgx in prod, in-memory `MemStore` for tests/local.

- **Exposes (gRPC `LedgerService`):** `PostTransaction` (the only write path),
  `Reserve`, `CommitReservation`, `ReleaseReservation`, `GetBalance`.
- **Calls:** nothing (leaf of the sync graph).
- **Produces:** `ledger.posting.recorded` via a **transactional outbox** (CDC to the
  lake) — see [`05-event-processing.md`](05-event-processing.md), [`06-data-lake.md`](06-data-lake.md).
- **Consumes:** none.
- **Data stores:** PostgreSQL — immutable journal with `UPDATE`/`DELETE`-blocking
  triggers, a `DEFERRABLE INITIALLY DEFERRED` balance constraint, unique idempotency
  indexes, and the outbox table. Balances are derived, never stored.
- **Scaling.** Vertical first (a single ACID writer is correct-by-construction);
  read replicas for `GetBalance`; later, shard by `asset` or `owner_id` range since
  cross-asset transactions are rare. Writes are serialized via unique indexes +
  `SELECT … FOR UPDATE` on reservations (linearizable; proven by `-race` tests).
- **Failure modes & responses.** Unbalanced legs → `INVALID_ARGUMENT` (rejected
  before persistence and again at COMMIT). Idempotent replay → original tx returned.
  Same key/different payload → `ALREADY_EXISTS`. Illegal reservation transition →
  `FAILED_PRECONDITION`. DB down → write path fails closed (no money moves).
- **SLOs.** Availability 99.99% (it gates all value movement). `PostTransaction`/
  `Reserve` p99 < 25 ms in-region. Correctness: **zero** tolerance — it is
  mathematically impossible to commit money into existence.

## signing-service (TS)

**Responsibility.** The custody boundary — the only component permitted to produce a
signature over custodied value. Owns keys (MPC shares + HSM), enforces a data-driven
policy engine, routes to hot/warm/cold tiers, brokers async human-quorum approvals.
**Posture:** synchronous gRPC for HOT; asynchronous for WARM/COLD. **Tech:** Node/TS;
`MpcSigner` (threshold-ECDSA, Shamir t-of-n) and `HsmSigner` (PKCS#11) custody
backends; real secp256k1 signatures. Deliberately isolated: own network segment,
deploy cadence, on-call.

- **Exposes (gRPC `SigningService`):** `Sign`, `RequestApproval`, `GetPolicy`.
- **Calls:** nothing in the value path (keys never leave).
- **Produces:** `signing.approval.granted` (the only event it emits).
- **Consumes:** none over Kafka (operator approvals arrive via its own API).
- **Data stores:** Redis-backed ports — idempotency store, **atomic** velocity store
  (WATCH/MULTI), nonce guard, kill-switch flag (survives restart); append-only audit
  log. Key material in MPC shares / HSM token (simulated to the documented boundary).
- **Scaling.** Horizontal for HOT signing (stateless given shared Redis); throughput
  bounded by the MPC quorum round-trips, not CPU. WARM/COLD are human-bounded.
- **Failure modes.** Kill-switch engaged → `ABORTED`. Tier downgrade →
  `INVALID_ARGUMENT`. Cap/allowlist/gas-spike/fat-finger → `FAILED_PRECONDITION`/
  domain reason. Replay mismatch → `ALREADY_EXISTS`. Fails **closed** — the safe
  failure for a signer is *not signing*.
- **SLOs.** HOT `Sign` p99 < 250 ms. Availability 99.95% (a hot outage stalls
  withdrawals but never risks funds — sagas park, reservations hold). Policy
  correctness: zero tolerance.

## wallet (TS)

**Responsibility.** Address lifecycle: deterministic derivation of per-user deposit
addresses, the `address → user` map (so the indexer can attribute funds), sweep
planning. **Holds no private keys** — receive-address derivation is xpub-only.
**Posture:** synchronous gRPC. **Tech:** Node/TS; HD derivation (BIP-32/44),
Postgres of record + Redis cache.

- **Exposes (gRPC `WalletService`):** `DeriveDepositAddress`, `ResolveAddress`.
- **Calls:** none.
- **Produces/Consumes:** none (it is a sync lookup service).
- **Data stores:** Postgres (address inventory, derivation indices) + Redis (the hot
  reverse-lookup map hit by the indexer at high RPS).
- **Scaling.** `ResolveAddress` is the high-RPS path — served from Redis, backed by
  Postgres; horizontally scalable, near-stateless. See [`09-high-load.md`](09-high-load.md).
- **Failure modes.** Unknown address → `user_id=""` (*not ours*), never an error.
  Redis miss → Postgres fallback (slower, correct). Derivation collisions impossible
  (deterministic path per `(user, chain, asset)`).
- **SLOs.** `ResolveAddress` p99 < 5 ms (cache hit); availability 99.95% (a stall
  delays *detection*, not settlement).

## crypto-orchestrator (TS)

**Responsibility.** The high-throughput saga engine bridging the async event world
to the synchronous ledger and signer. Owns the deposit and withdrawal flows; treats
reorgs as routine compensation. **Posture:** async (Kafka consumer) issuing sync gRPC
commands. **Tech:** Node/TS; explicit persisted state machine; pure next-step plan.

- **Calls (gRPC):** `ledger-core` (`Reserve`/`Commit`/`Release`/`PostTransaction`),
  `signing-service` (`Sign`/`RequestApproval`); HTTP `gas-oracle` (estimate/select),
  `node-gateway` (broadcast).
- **Consumes:** `chain.deposit.detected`, `chain.deposit.confirmed`,
  `chain.reorg.detected`, `withdrawal.requested`, `withdrawal.confirmed`,
  `withdrawal.failed`, `signing.approval.granted`.
- **Produces:** `withdrawal.signed`, `withdrawal.broadcast`, (and `withdrawal.failed`
  on compensation).
- **Data stores:** Redis — `sagaStore` (durable `status`), `pendingCreditStore`.
- **Scaling.** Horizontal by Kafka partitions; a user's saga is serial on one
  partition (`userId` key). Transaction **batching** (`batcher.ts`) amortises EVM
  21k-gas base / UTXO input overhead across N payouts with built-in backpressure
  (`maxInFlightBatches`, `maxQueueDepth` awaits a free slot).
- **Failure modes & compensation.** Crash mid-saga → reload status, `nextAction`
  re-drives (commits one step at a time, lands cleanly between steps). Gas spike /
  policy reject / broadcast refusal after reserve → `ReleaseReservation` + emit
  `withdrawal.failed`. Duplicate facts → terminal-status guards make them no-ops.
- **SLOs.** HOT withdrawal request→broadcast p99 < 2 s (excluding chain). Consumer
  lag < 1 s p95. Zero double-reserve / double-send (idempotency-proven in tests).

## chain-indexer (TS)

**Responsibility.** Reorg-safe ingestion of EVM + UTXO chains: detection,
confirmation lifecycle, reorg detection/rollback, dropped/replaced withdrawal
detection. Emits **facts only**, never moves money. **Posture:** async producer.
**Tech:** Node/TS; pure core (`reorg.ts` ring buffer + common-ancestor walk,
`confirmations.ts`, `finality.ts`) over injected `ChainAdapter`s (viem EVM, JSON-RPC
UTXO).

- **Calls:** `node-gateway` (RPC), `wallet` (`ResolveAddress`, Redis-cached).
- **Produces:** `chain.block.observed`, `chain.deposit.detected`,
  `chain.deposit.confirmed`, `chain.reorg.detected`, `withdrawal.failed`
  (dropped/replaced/reverted).
- **Consumes:** `withdrawal.broadcast` (the watcher tracks `(from, nonce)` slots).
- **Data stores:** Redis — confirmation cursor, block-hash history ring buffer,
  pending-deposit set.
- **Scaling.** One logical owner per chain (ordering depends on it); parallelism is
  *across* chains, and within a chain by partitioning detection work after the serial
  reorg check. `chain`-keyed block/reorg topics preserve per-chain order.
- **Failure modes.** Reorg ≤ `historyDepth` → routine rollback + `reorg.detected`.
  Reorg > buffer → `beyondBuffer` → **page operator** (final value may be invalid).
  Bad node → masked by `node-gateway`. Address resolve miss → ignore (not ours).
- **SLOs.** Head-lag < 2 blocks p95 per chain (the `chain.block.observed` lag metric).
  Detected emitted < 1 block after inclusion. Zero missed deposits below buffer depth.

## node-gateway (TS)

**Responsibility.** The RPC abstraction layer: load-balances self-hosted nodes,
fails over to managed providers (Infura/Alchemy/QuickNode), delivers "four nines" of
RPC uptime behind one JSON-RPC proxy. **Posture:** synchronous HTTP/RPC. **Tech:**
Node/TS; pure `core/` (selection, circuit breaker, EWMA, consistency guard, hedge,
token bucket) over an injected clock.

- **Exposes (HTTP):** `POST /rpc/:chain` (proxied JSON-RPC), `GET /health`.
- **Calls:** upstream nodes/providers per chain.
- **Produces/Consumes:** none (sync proxy); health is scraped.
- **Data stores:** in-memory endpoint runtime state (breaker, EWMA latency,
  quarantine, token buckets); no DB of record.
- **Scaling.** Horizontal, stateless replicas (each maintains its own health view).
  Reads are **hedged** (collapse tail latency, free mid-request failover); writes go
  to **exactly one** endpoint (no double-broadcast / nonce confusion). Self-hosted
  (tier 0) preferred until genuinely unusable. See [`07-node-infrastructure.md`](07-node-infrastructure.md).
- **Failure modes.** No usable upstream → `503 NoHealthyEndpoint`. Forked/buggy
  provider → consistency guard quarantines it (median head reference). Failing
  endpoint → breaker opens. Rate-limit pressure → token bucket sheds to next tier.
- **SLOs.** Effective RPC availability 99.99% (the number the rest of the platform
  assumes). Read p99 with hedging < 150 ms in-region.

## gas-oracle (TS)

**Responsibility.** EIP-1559 fee estimation (slow/normal/fast + gas-spike guard) and
UTXO coin selection (branch-and-bound, knapsack fallback, dust/change-aware).
**Posture:** synchronous HTTP. **Tech:** Node/TS; pure cores (`eip1559.ts`,
`coinSelect.ts`) over a node-gateway client + Redis cache.

- **Exposes (HTTP):** `POST /evm/estimate`, `POST /utxo/select`, `GET /health`.
- **Calls:** `node-gateway` (`eth_feeHistory`, UTXO data).
- **Produces/Consumes:** none.
- **Data stores:** Redis cache (TTL < 1 block — fee data is freshness-critical but
  hot-cacheable across all withdrawals in the same block).
- **Scaling.** Horizontal, stateless; the cache makes it cheap at high RPS (one
  `feeHistory` per block serves every estimate). All bigints cross the wire as
  decimal strings (wei/large sats overflow float64).
- **Failure modes.** Spike block → base component capped at `median(base) ×
  surgeCap` before headroom (the quote tracks trend, not an outlier). Insufficient
  UTXOs → `insufficient_funds`. node-gateway down → stale cache within TTL, else fail.
- **SLOs.** `/evm/estimate` p99 < 20 ms (cache hit). Availability 99.9% (a stall
  delays a withdrawal; it never risks funds).

---

## Data ownership

Single-writer per dataset; everyone else reads a copy or asks the owner.

| Data | Owner | Store | Others access via |
|---|---|---|---|
| Accounts, Transactions, Postings, Reservations, balances | `ledger-core` | PostgreSQL (immutable) | gRPC `GetBalance`; `ledger.posting.recorded` CDC |
| Address inventory + `address→user` map | `wallet` | Postgres + Redis | gRPC `ResolveAddress`/`Derive…` |
| Withdrawal saga state | `crypto-orchestrator` | Redis | (private) saga facts on Kafka |
| Pending-deposit set, confirmation cursor, block history | `chain-indexer` | Redis | chain facts on Kafka |
| Keys, policy, velocity, idempotency, kill-switch, audit | `signing-service` | MPC/HSM + Redis | gRPC `Sign`/`GetPolicy`; `approval.granted` |
| Fee/UTXO quotes | `gas-oracle` | Redis cache | HTTP |
| Endpoint health / routing state | `node-gateway` | in-memory | `/health` |
| Analytical copies (bronze/silver/gold) | data platform | S3 + Iceberg | the lake, not the OLTP stores |

## Cross-links

- What these services do for the business → [`01-business-capabilities.md`](01-business-capabilities.md)
- How they cooperate in flows → [`02-business-processes.md`](02-business-processes.md)
- The objects they own → [`03-business-objects.md`](03-business-objects.md)
- Event backbone → [`05-event-processing.md`](05-event-processing.md) · Node strategy → [`07-node-infrastructure.md`](07-node-infrastructure.md) · Custody → [`08-security-wallets.md`](08-security-wallets.md) · Throughput → [`09-high-load.md`](09-high-load.md)
