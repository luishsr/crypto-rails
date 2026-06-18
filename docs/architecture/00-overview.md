# 00 — System Overview

> Canonical reference for the platform. Every other document and service defers
> to the service list, ports, conventions, and two core flows defined here.

## The core problem

Banking is **synchronous and strongly consistent**: when you move money, an ACID
transaction either commits or it doesn't, and the balance is authoritative the
instant it returns. Blockchains are **asynchronous and only *probabilistically*
final**: a transaction is "done" only after enough confirmations, and even then
a reorg can un-happen it. Crypto Rails is the orchestration layer that lets these
two worlds cooperate without either corrupting the other.

The guiding rule: **the ledger (synchronous, Go) is the source of truth for
value; the chain (asynchronous, observed by TypeScript) is the source of truth
for facts.** Events flow chain → orchestrator → ledger; value never moves on a
single unconfirmed signal.

## Service catalog

| Service | Lang | Sync/Async | Responsibility | Port |
|---|---|---|---|---|
| `ledger-core` | Go | sync (gRPC) | Immutable double-entry ledger; the value source of truth | 50051 |
| `signing-service` | TS | sync (gRPC) + async | Key custody (MPC/HSM), policy engine, hot/warm/cold tiers | 50052 |
| `wallet` | TS | sync (gRPC) | Address derivation (xpub), address→user resolution | 50054 |
| `crypto-orchestrator` | TS | async (Kafka) | Deposit/withdrawal **sagas**; bridges events ↔ ledger gRPC | — |
| `chain-indexer` | TS | async (Kafka) | EVM+UTXO ingestion, reorgs, confirmations, dropped tx | — |
| `node-gateway` | TS | sync (HTTP/RPC) | Self-hosted node pool + Infura/Alchemy/QuickNode failover | 8081 |
| `gas-oracle` | TS | sync (HTTP) | EIP-1559 fee estimation + UTXO coin selection | 8082 |

Infrastructure: **Redpanda/MSK** (Kafka API) for the event backbone,
**PostgreSQL** for the immutable ledger, **Redis** for hot state (address maps,
nonces, confirmation cursors).

## Container view (C4 level 2)

```mermaid
flowchart LR
  subgraph chains["Blockchains"]
    EVM[(EVM: ETH/BSC/Polygon)]
    UTXO[(UTXO: BTC/LTC)]
  end

  subgraph rpc["RPC layer"]
    NG[node-gateway<br/>self-host + provider failover]
  end

  subgraph async["Async world (TypeScript)"]
    IDX[chain-indexer]
    ORCH[crypto-orchestrator<br/>sagas]
    GAS[gas-oracle]
  end

  subgraph custody["Custody (isolated)"]
    SIGN[signing-service<br/>MPC / HSM]
  end

  subgraph sync["Sync world (Go core)"]
    LED[ledger-core<br/>double-entry ACID]
  end

  BUS{{Kafka backbone}}
  PG[(PostgreSQL<br/>immutable ledger)]
  RD[(Redis<br/>hot state)]
  LAKE[(Data lake)]

  EVM & UTXO <--> NG
  NG --> IDX
  IDX -- chain.deposit.* / reorg --> BUS
  BUS --> ORCH
  ORCH -- gRPC PostTransaction/Reserve --> LED
  ORCH -- gRPC Sign --> SIGN
  ORCH -- HTTP estimate --> GAS
  SIGN -- signed tx --> NG
  LED --> PG
  IDX <--> RD
  LED -- outbox CDC --> BUS
  BUS -- ledger.posting.recorded --> LAKE
```

## Flow 1 — Deposit (chain → ledger)

A deposit is **detected** early (so the user sees pending funds) but only
**credited as spendable** after per-asset finality. This two-step model is what
makes us reorg-safe.

```mermaid
sequenceDiagram
  participant C as Chain
  participant IDX as chain-indexer
  participant K as Kafka
  participant ORCH as orchestrator
  participant LED as ledger-core

  C->>IDX: new block (via node-gateway)
  IDX->>IDX: match outputs to user deposit addrs (Redis)
  IDX->>K: chain.deposit.detected (N confirmations)
  K->>ORCH: detected
  ORCH->>LED: PostTransaction (credit pending_incoming) [idempotent]
  Note over IDX: blocks accrue confirmations
  IDX->>K: chain.deposit.confirmed (>= finality)
  K->>ORCH: confirmed
  ORCH->>LED: PostTransaction (pending_incoming -> available) [idempotent]
```

## Flow 2 — Withdrawal (ledger → chain, two-phase + saga)

Funds are **reserved** before anything touches the chain, so a balance can never
be double-spent while a transaction is in flight. The reservation is **committed**
on finality or **released** on failure.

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
  ORCH->>GAS: estimate fee / select UTXOs
  ORCH->>SIGN: Sign (tier by amount; policy enforced)
  SIGN-->>ORCH: signature  (or async approval for warm/cold)
  ORCH->>NG: broadcast signed tx
  ORCH->>K: withdrawal.broadcast
  IDX->>K: withdrawal.confirmed (>= finality)
  K->>ORCH: confirmed
  ORCH->>LED: CommitReservation(actualFee, txHash)
  Note over ORCH,LED: on drop/replace/revert -> ReleaseReservation
```

## Conventions (binding across the repo)

1. **Money is never a float.** Integer minor units + asset + scale. Wei is a
   decimal string (overflows int64). Enforced in proto `Money` and TS `Money`.
2. **At-least-once everywhere.** Every state mutation is idempotent on a key
   derived deterministically from the triggering fact (e.g. `chain:txHash:logIndex`).
3. **Events are past-tense facts; commands are gRPC or `*.requested` topics.**
4. **Per-partition ordering is the only ordering.** Topics are keyed by the
   entity whose order matters (usually `userId`).
5. **The signer owns keys and policy.** No other service can produce a signature
   or relax a limit. Compromise of orchestration ≠ ability to withdraw.
6. **Finality is per-asset config**, not a constant. See `08-security-wallets.md`
   and `chain-indexer` confirmation table.

See `docs/adr/` for *why* behind each of these.
