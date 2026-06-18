# gas-oracle

Fee estimation and **UTXO management** for Crypto Rails (overview.md: HTTP on
`:8082`). Two responsibilities, both pure cores behind a thin HTTP shell:

1. **EIP-1559 fee estimation** for EVM chains — fast / normal / slow tiers with a
   gas-spike guard.
2. **UTXO coin selection** — branch-and-bound with a knapsack fallback, dust- and
   change-aware.

Live data comes from **node-gateway** (`NODE_GATEWAY_URL`) and is cached in Redis;
the math is dependency-injected and unit-tested with zero network.

## API

| Method & path | Body | Returns |
|---|---|---|
| `POST /evm/estimate` | `{ chain, gasLimit?, asset?, scale? }` | base fee + `slow/normal/fast` `{maxFeePerGas, maxPriorityFeePerGas}` (+ a `fee` Money quote when `gasLimit`+`asset`+`scale` are given) |
| `POST /utxo/select` | `{ utxos[], targetValue, feeRate?, chain?, sizes?, dustThreshold?, numRecipientOutputs?, asset?, scale? }` | selected `inputs`, `feeSats`, `change`, `hasChange`, `strategy` |
| `GET /health` | — | `{ status: "ok" }` |

All bigints (wei, satoshis) cross the wire as **decimal strings** — wei and large
sat values overflow float64. Bodies are validated with zod before the core runs.

## EIP-1559 estimation

```mermaid
flowchart LR
  NG[node-gateway<br/>eth_feeHistory] --> CACHE[(Redis cache · TTL &lt; 1 block)]
  CACHE --> WIN[base-fee window<br/>+ reward percentiles 10/50/90]
  WIN --> CAP{pending base &gt;<br/>median × surgeCap?}
  CAP -- yes --> CB[cap base = median × surgeCap<br/>gas-spike guard]
  CAP -- no --> PB[use pending base]
  CB --> HR
  PB --> HR[base × 1.125^includeBlocks<br/>headroom]
  HR --> OUT
  TIP[median tip per percentile<br/>floored at minPriorityFee] --> OUT[maxFee = base+headroom + tip<br/>per tier]
```

The math (full derivation in `src/core/eip1559.ts`):

- Post-1559 each block has a protocol-set **base fee** that is *burned* and moves
  ±12.5%/block toward a 50% gas target. The next block's base fee is already known
  (`eth_feeHistory` returns it), so we anchor on it.
- The **priority fee** (tip) goes to the validator and sets your inclusion speed.
  We estimate it per tier from recent reward percentiles (10/50/90 → slow/normal/
  fast), taking the median across the window for robustness, floored at a minimum.
- You submit `maxFeePerGas` (a ceiling) and `maxPriorityFeePerGas`. Since the base
  fee can rise 12.5%/block, the ceiling needs **headroom**: `base × 1.125^includeBlocks`.
- **Gas-spike guard:** a transient spike block would blow up the headroom, so the
  base component is capped at `median(recentBase) × surgeCapMultiplier` first — the
  quote tracks the trend, not an outlier.

## UTXO coin selection

```mermaid
flowchart TD
  A[target + sizes + feeRate] --> EV[effective value per coin<br/>value − feeRate·inSize<br/>drop ≤ 0 uneconomical]
  EV --> BNB{branch & bound:<br/>subset sum in<br/>[targetEff, targetEff+costOfChange]?}
  BNB -- found --> CL[CHANGELESS<br/>surplus donated to fee]
  BNB -- none --> KN[knapsack: greedy by value<br/>until target + fee covered]
  KN --> CHG{change ≥ dust?}
  CHG -- yes --> WC[add change output]
  CHG -- no --> DUST[drop change → donate to fee]
  KN -- can't cover --> INS[insufficient_funds]
```

- **Branch-and-bound** first hunts for a *changeless* solution: a coin subset whose
  effective value lands within `costOfChange` of the target. A changeless tx is
  cheaper and doesn't bloat the UTXO set, so it wins whenever one exists. Work is
  done in **effective-value** space (`value − feeRate·inputSize`) because the fee
  depends on the input count; coins with non-positive effective value are dropped.
- **Knapsack fallback** greedily accumulates coins and creates a change output —
  unless the change is below the **dust threshold**, in which case it is dropped and
  donated to the fee.
- Fee model: `(nInputs·inSize + nOutputs·outSize + overhead) · feeRate` (sat/vByte).

See `src/core/coinSelect.ts`.

## Layout

```
src/core/  eip1559.ts (percentile + surge cap)  ·  coinSelect.ts (BnB + knapsack)
src/io/    gateway.ts (node-gateway client)  ·  cache.ts (Redis/in-mem)
           feeOracle.ts (cache + estimate)  ·  server.ts (HTTP + zod)  ·  logger.ts
```

## Run

```bash
npm run build -w @crypto-rails/gas-oracle
npm test  -w @crypto-rails/gas-oracle   # vitest: percentile/surge-cap + coin selection
```

Config via env: `PORT` (8082), `REDIS_URL`, `NODE_GATEWAY_URL`.
