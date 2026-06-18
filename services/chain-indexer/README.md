# chain-indexer

The **reorg-safe ingestion engine** for Crypto Rails. It observes both EVM
(Ethereum / BSC / Polygon) and UTXO (Bitcoin / Litecoin) chains, attributes
inbound funds to users, and drives the deposit confirmation lifecycle — while
treating chain reorganisations as a first-class, expected event rather than an
edge case.

> The chain is the source of truth for **facts**; the ledger is the source of
> truth for **value** (see `docs/architecture/00-overview.md`). This service only
> ever emits *facts* — `chain.deposit.detected`, `chain.deposit.confirmed`,
> `chain.reorg.detected`, `withdrawal.failed` — and never moves money itself.

## Why two-phase deposits

A blockchain is only *probabilistically* final. So a deposit is recognised in two
steps, which is what makes us reorg-safe:

1. **detected** at 1 confirmation — the user sees pending funds immediately.
2. **confirmed** once the block crosses the chain's finality threshold — only
   then is the balance credited as spendable.

Finality is **per-chain config**, not a constant (`src/core/finality.ts`):

| Chain    | Required confs | ≈ wall-clock | Why |
|----------|---------------:|-------------:|-----|
| Ethereum | 12 | ~2.5 min | Long-standing exchange default; same-slot reorgs vanishingly unlikely |
| BSC      | 15 | ~45 s | 3s blocks, 21 validators, historically short-reorg prone |
| Polygon  | 128 | ~4.5 min | Has produced 100+ block reorgs; sits inside a Heimdall checkpoint window |
| Bitcoin  | 3 | ~30 min | Risk-adjusted custodial threshold; PoW reorgs >2 need enormous hashpower |
| Litecoin | 6 | ~15 min | 2.5-min blocks; comparable PoW risk profile to BTC at 3 |

## Architecture

Everything hard is a **pure function over injected dependencies**, so the engine
is unit-testable with no chain, Redis or Kafka:

```
src/core/
  reorg.ts          ← the centerpiece: ring buffer + common-ancestor walk (pure)
  confirmations.ts  ← confirmation arithmetic (pure)
  idempotency.ts    ← deterministic at-least-once keys (pure)
  withdrawals.ts    ← dropped/replaced decision logic (pure)
  finality.ts       ← per-chain confirmation table
  indexer.ts        ← the conductor: one tick = scan → reorg-check → confirm
  withdrawalWatcher.ts
src/adapters/
  evm.ts            ← viem-backed ChainAdapter
  utxo.ts           ← Bitcoin-Core JSON-RPC ChainAdapter
src/io/
  cursor.ts, pendingDeposits.ts, walletResolver.ts, publisher.ts, logger.ts
```

Both adapters implement one `ChainAdapter` interface, so the reorg walk and the
confirmation loop are written once and serve both families — `parentHash` (EVM)
and `previousblockhash` (UTXO) are the same idea.

## Reorg algorithm

When a block's parent doesn't match the hash we stored at `height-1`, we walk the
**new** branch backwards (following `parentHash`) until it intersects a height
whose stored canonical hash matches — that height is the common ancestor.
Everything above it is orphaned.

```mermaid
flowchart TD
  A[new block H, parentHash P] --> B{stored hash at H == this hash?}
  B -- yes --> KNOWN[already have it · no-op]
  B -- no --> C{stored hash at H-1 exists?}
  C -- no --> GAP[gap · cold start · accept]
  C -- yes --> D{stored hash at H-1 == P?}
  D -- "yes, nothing at H" --> EXT[linear extension · ingest]
  D -- "yes, different block at H" --> ONE[1-block tip replacement<br/>ancestor = H-1]
  D -- no --> W[walk new branch back via parentHash]
  W --> E{stored hash at cursor height == cursor hash?}
  E -- no --> F[descend to parentHash] --> E
  E -- yes --> ANC[common ancestor found]
  ONE --> R
  ANC --> R[emit chain.reorg.detected<br/>depth · newTip · orphanedTxHashes]
  R --> RW[rewind cursor + history + pending deposits to ancestor]
  W -. runs off buffer floor .-> BB[beyondBuffer = true · PAGE OPERATOR]
```

A reorg deeper than the per-chain `historyDepth` ring buffer is flagged
`beyondBuffer` — it means blocks we may have already treated as final could be
invalid, which is an incident, not a routine rollback.

## Confirmation lifecycle

```mermaid
sequenceDiagram
  participant C as Chain
  participant IDX as chain-indexer
  participant K as Kafka
  C->>IDX: block N contains credit to user deposit addr
  IDX->>IDX: resolve address→userId (WalletService, Redis-cached)
  IDX->>K: chain.deposit.detected (1 conf)
  Note over IDX: tip advances each tick
  loop until tip - N + 1 >= requiredConfirmations
    C->>IDX: new tip
  end
  IDX->>K: chain.deposit.confirmed (final)
  Note over IDX,K: if block N is orphaned first → pending deposit dropped, no confirm
```

## Dropped / replaced withdrawals

The watcher consumes `withdrawal.broadcast`, then on each tick checks each
tracked tx: if a different tx now occupies the same `(from, nonce)` slot it is a
**replacement** (RBF / speed-up / cancel); if it is not mined within the drop TTL
it is **dropped**. Either way it emits `withdrawal.failed` so the orchestrator
releases the ledger reservation. Success is handled by the normal confirmation
path, not here.

## At-least-once / idempotency

Kafka is at-least-once, so every emit carries a deterministic `idempotencyKey`
derived only from the on-chain fact: `(chain, txHash, logIndex|vout)` for
deposits. A replay of the same fact carries the same key and downstream upserts
are no-ops. Partition keys: `userId` for deposits (a user's saga stays serial),
`chain` for block/reorg facts (per-chain ordering is what rollback relies on).

## Run

```bash
npm run build -w @crypto-rails/chain-indexer
npm test  -w @crypto-rails/chain-indexer   # vitest: simulated-fork reorg suite
```

Config via env: `CHAINS`, `REDIS_URL`, `KAFKA_BROKERS`, `WALLET_URL`,
`RPC_URL_<CHAIN>` (defaults to `node-gateway:8081`), `POLL_INTERVAL_MS`.
