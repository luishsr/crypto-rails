# ADR-0009: Outbound transaction batching and throughput

- Status: Accepted
- Date: 2026-06
- Deciders: Crypto Architecture, Finance, Core Banking
- Tags: throughput, batching, gas, utxo, backpressure, performance

## Context

The JD requires defining *"strategies for transaction batching, gas fee estimation, and
UTXO management to ensure the system handles thousands of requests per second without
clogging."* Outbound withdrawals are the bottleneck-prone path:

- **A single hot key advances one nonce at a time.** EVM transactions from one address
  must be mined in nonce order; naïvely, one signature → one broadcast → wait → next nonce
  caps payout throughput at the chain's inclusion rate, regardless of how many withdrawals
  are queued.
- **Fixed per-tx cost dominates at volume.** Each EVM tx pays a **21,000-gas base** plus
  one nonce slot and one broadcast round-trip; each UTXO input adds vBytes (fee) and burns
  a coin. Paid once per payout, this overhead is the cost wall at thousands of payouts.
- **Gas is volatile and is custodied value.** A fee estimated during a spike, or tampered,
  is real money leaving the omnibus.
- **Unbounded queues kill Node.js.** A slow chain with an in-memory backlog grows the heap
  until V8 OOMs — the classic Node failure ([`09-high-load.md`](../architecture/09-high-load.md) §6).

## Decision

**Batch outbound transactions within a short window, with built-in backpressure**, rather
than sending one transaction per withdrawal. Implemented in
`crypto-orchestrator/src/core/batcher.ts` and mirrored on-chain by `BatchDisburser.sol`.

- **EVM: multicall-style batching.** N user payouts in a window are aggregated into one
  transaction via a `BatchDisburser` (multicall) contract — **one nonce, one 21,000-gas
  base, one broadcast** amortised across N transfers. The contract carries `onlyHotWallet`
  + a per-call **fat-finger cap** so a batch can't be abused or fat-fingered (defense in
  depth with the signer policy, ADR-0011).
- **UTXO: batched outputs.** Many payouts become **multiple outputs of one transaction**,
  amortising the per-input/overhead vBytes; `gas-oracle` coin selection
  (`coinSelect.ts`) runs **branch-and-bound for a changeless solution first** (cheaper,
  doesn't bloat the UTXO set), falling back to dust-aware greedy knapsack.
- **Gas estimation feeds the batch** (`gas-oracle /evm/estimate`, EIP-1559): anchor on the
  known next-block base fee from `eth_feeHistory`, cache per chain for **< 1 block** (one
  `feeHistory` serves every estimate that block), and **cap the base component at
  `median(recentBase) × surgeCap`** before headroom so a spike block doesn't blow up every
  quote. The signer independently rejects a fee above the per-asset ceiling.
- **Backpressure is built in.** `maxInFlightBatches` caps concurrent flushes and
  `maxQueueDepth` makes `submit()` **await a free slot** — a slow chain applies
  backpressure to *producers* instead of growing memory unboundedly.
- **The window is a tunable tradeoff**: a larger window batches more (higher throughput,
  lower per-payout gas) at the cost of added latency before a payout is broadcast; the
  batch also flushes early on a size threshold.

## Alternatives considered

### A. One transaction per withdrawal (no batching)
- **Pros:** simplest; lowest *per-payout latency* (no window wait); failures are isolated
  (one bad payout can't affect siblings); trivial nonce bookkeeping.
- **Cons (rejected as the default):** throughput is capped by **one nonce advancing
  serially** through chain inclusion; every payout pays the **full fixed per-tx cost**
  (21k gas / UTXO input overhead) — ruinous and slow at thousands of payouts. It optimizes
  latency for the *individual* tx while failing the *aggregate* throughput and cost
  targets the JD sets. We keep it available as a **fallback** for urgent/large single
  withdrawals where isolation matters more than amortization.

### B. Many parallel hot keys / addresses (horizontal nonce parallelism)
- **Pros:** more nonces = more concurrent in-flight txns without batching contract logic.
- **Cons (rejected as the primary lever):** more hot keys = **more custody blast radius**
  to defend and reconcile (each is a signable surface — ADR-0003), more on-chain
  consolidation overhead, and more complex float management — all to dodge a fixed cost
  that batching simply *amortizes*. It also doesn't reduce per-payout gas at all. A *small*
  number of hot keys can complement batching for parallelism, but the cost win comes from
  batching, not from multiplying keys.

### C. Layer-2 / payment-channel rails for payouts
- **Pros:** dramatically cheaper and faster per payout; designed for high-frequency
  transfers.
- **Cons (rejected as the general answer):** uneven cross-chain support (nothing analogous
  on UTXO), bridge/exit risk and added custody complexity, and users withdraw to L1
  addresses they specify — we can't force an L2. A possible *optimization* for specific
  asset pairs, not the platform-wide throughput mechanism.

### D. Unbounded async queue + fire-and-forget broadcasting (no backpressure)
- **Pros:** simplest code; maximal apparent concurrency; no `submit()` blocking.
- **Cons (rejected):** a slow chain or RPC stall grows an in-memory backlog until the Node
  process **OOMs** — and the orchestrator is a custodian that *cannot* crash mid-saga.
  Bounded queues (`maxQueueDepth`, `maxInFlightBatches`) that *await* a slot turn overload
  into backpressure to producers, keeping the heap flat. Non-negotiable for a Node service
  under sustained load.

## Consequences

### Positive
- **Throughput multiplier**: payout rate scales with N-per-batch, not with one serial
  nonce; **gas cost per payout drops** (one 21k base / one input set amortised across N).
- **Cost-stable estimates**: cached, spike-capped EIP-1559 quotes shield every concurrent
  withdrawal from a single volatile block, and the signer's ceiling guards custodied value.
- **Small UTXO set / low fees**: branch-and-bound changeless selection + batched outputs
  keep the coin set lean.
- **Memory-safe under load**: bounded queues + backpressure prevent the Node OOM failure
  mode; on-chain `onlyHotWallet` + per-call cap bound batch misuse.

### Negative
- **Latency tax**: a payout waits up to the batch window before broadcast (the explicit
  throughput-vs-latency trade).
- **Failure coupling**: a poorly-built batch can fail as a unit; batches need careful
  construction and per-call caps so one entry can't poison the rest.
- **More moving parts**: window/size tuning, the disburser contract, coin-selection
  heuristics, and backpressure thresholds to operate.

### Mitigations
- The window is **tunable and size-bounded** (flush early on size) so latency stays
  predictable; urgent/large payouts can fall back to one-tx-per-withdrawal (Alt A).
- `BatchDisburser` enforces `onlyHotWallet` + a per-call fat-finger cap on-chain; the
  signer re-checks every leg's caps/velocity off-chain (ADR-0011) — defense in depth.
- Backpressure thresholds are load-tested via synthetic withdrawal storms; soak tests
  watch event-loop lag and heap growth ([`09-high-load.md`](../architecture/09-high-load.md)).
- All gas/sat math is **integer** (decimal strings on the wire — float64 overflow), per
  ADR-0005.

## Related
- [ADR-0002](0002-custodial-vs-noncustodial.md) — pooled omnibus custody is what makes cross-user batching possible.
- [ADR-0004](0004-self-hosted-vs-managed-rpc.md) — broadcast is the single-endpoint write path; RPS capacity.
- [ADR-0005](0005-double-entry-ledger-postgres.md) — integer money; reserve/commit reflect actual vs estimated fee.
- [ADR-0010](0010-redis-state-and-caching.md) — the fee cache and saga/nonce state that back the batcher.
- [ADR-0011](0011-signing-policy-and-failsafes.md) — gas-spike, fat-finger, and per-tx caps on every payout.
- Architecture: [`09-high-load.md`](../architecture/09-high-load.md), [`04-microservices.md`](../architecture/04-microservices.md), `contracts/` (`BatchDisburser.sol`).
</content>
