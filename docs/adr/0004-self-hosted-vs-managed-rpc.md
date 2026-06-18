# ADR-0004: RPC strategy — self-hosted nodes with managed-provider failover

- Status: Accepted
- Date: 2026-06
- Deciders: Crypto Architecture, DevOps/SRE, Finance
- Tags: infrastructure, rpc, nodes, availability, cost

## Context

Every chain interaction — deposit detection, balance reads, fee estimation, broadcast —
goes through an RPC endpoint. The JD makes this an explicit responsibility: *"Manage the
decision-making process between running self-hosted nodes on AWS versus utilizing
external RPC providers (Infura/Alchemy/QuickNode) to ensure **99.99% uptime** for wallet
balances and transfers."*

The forces:

- **Uptime is non-negotiable.** RPC is the substrate the whole platform assumes; if the
  indexer is blinded we *miss deposits*, and if broadcast fails we can't pay users.
  99.99% = ~52 min/year of allowed downtime.
- **No single source clears the bar.** A single self-hosted node realistically does
  ~99.5% (sync stalls, disk pressure, client upgrades). A single managed vendor offers
  ~99.9% SLA. Neither alone is four-nines.
- **Cost scales with RPS.** We push thousands of RPS (per-block `eth_getLogs`, balance
  reads, fee history). Metered providers are cheap at low volume and *ruinous* at
  sustained high RPS; self-hosted has high fixed cost but ~free marginal RPS.
- **Correctness, not just liveness.** A *forked or lagging* provider is worse than a
  down one — it returns wrong-but-plausible data that can corrupt the deterministic
  systems downstream (reorg logic, confirmations). "Up" is not the same as "correct."
- **Latency & privacy.** Same-VPC nodes are lowest-latency and leak no query patterns;
  managed providers add an internet RTT and see our addresses.

(Full treatment in [`07-node-infrastructure.md`](../architecture/07-node-infrastructure.md).)

## Decision

Run **both**, and put a **`node-gateway`** in front to arbitrate — a tiered-failover
hybrid:

- **Tier 0 — self-hosted fleet on AWS** (geth/erigon, bitcoind; ≥ 2 full nodes per chain
  across AZs, plus an erigon archive tier for EVM). **Preferred for everything**:
  cheapest at our RPS, lowest latency, private. Traffic stays here until a node is
  *genuinely unusable*.
- **Tier 1 — managed providers** (Infura / Alchemy / QuickNode) as an **independent
  failure domain** for spillover and failover, engaged automatically by the gateway —
  *insurance, never the steady-state workhorse*.
- **The gateway composes availability**: every chain call from `chain-indexer`,
  `gas-oracle`, and orchestrator broadcast goes through `POST /rpc/:chain`, never
  directly to a node. With tier 0 at ~99.5% and an independent tier 1 at ~99.9%, the
  probability both are down at once is ~`0.005 × 0.001 = 5e-6` → ~99.999% theoretical,
  de-rated to a **99.99% SLO** for correlated failures (a chain halt, our VPC).

The gateway's mechanics (all pure functions in `node-gateway/core/`, unit-tested over an
injected clock — no sockets):
- **Tiered selection** — always prefer the lowest tier with a usable endpoint.
- **Circuit breaker** (per-endpoint closed/open/half-open) for *down* endpoints.
- **Consistency guard** — quarantine any endpoint whose head diverges from the **median**
  head (`maxLagBlocks`/`maxLeadBlocks`); a forked/lagging node is *wrong*, not *down*,
  and handled as a distinct failure class.
- **EWMA latency + error-rate routing**, **request hedging** for idempotent reads
  (fire next-best if the primary stalls past `hedgeDelayMs`; first success wins), and a
  per-endpoint **token bucket** to protect provider caps and our bill.
- **Reads vs writes are first-class**: reads are hedged across endpoints; writes
  (`eth_sendRawTransaction`) go to **exactly one** endpoint to avoid double-broadcast and
  nonce confusion.

## Alternatives considered

### A. Managed providers only (Infura/Alchemy/QuickNode, no own nodes)
- **Pros:** zero node ops; fast to launch; elastic; multi-region for free.
- **Cons (rejected):** **cost explodes at our RPS** — metered per-request billing on
  thousands of sustained RPS is the dominant infra line item. Caps throttle the indexer's
  per-block `eth_getLogs`. **Vendor lock-in** and constrained method sets (archive,
  trace, mempool are metered/premium). They **see our address and query patterns**
  (privacy leak). And a single vendor is ~99.9%, not four-nines; using several vendors
  to compose uptime is exactly the gateway pattern below, just without the cheap, private,
  low-latency tier 0.

### B. Self-hosted nodes only (no managed fallback)
- **Pros:** cheapest at scale (marginal RPS ≈ free); lowest latency (same VPC); private;
  full control of methods, tracing, archive, mempool.
- **Cons (rejected):** a single node is ~99.5%; even ≥ 2 across AZs share correlated
  failure modes (a bad client release, a chain-wide consensus bug, our VPC). Without an
  *independent* failure domain we can't credibly claim 99.99%. Node ops (sync, pruning,
  upgrades, on-call) are real. Self-hosting is the right *base*, but it needs a tier-1
  insurance domain it doesn't correlate with.

### C. A managed multi-provider aggregator/router (off-the-shelf RPC mesh)
- **Pros:** turns several managed vendors into one endpoint with failover; less to build
  than our own gateway.
- **Cons (rejected):** it can compose *managed* uptime but inherits managed *cost* at our
  RPS and gives us no cheap, private, low-latency tier 0. It also can't enforce *our*
  domain-specific correctness rules — the **consistency guard against a forked head** and
  the **single-endpoint write path for nonce safety** are exactly the behaviors a generic
  aggregator doesn't know it needs. Our problem isn't "many vendors," it's "many vendors
  *plus our own fleet*, with crypto-aware routing."

### D. Build vs buy the gateway — adopt an existing load balancer / service mesh
- **Pros:** less code; mature L7 LB features.
- **Cons (rejected):** generic LBs route on HTTP health, not on **blockchain head
  height/consistency**; they don't understand idempotent-read hedging vs single-write
  dispatch, per-endpoint chain-aware token budgets, or quarantining a node that's "up but
  lying." These are the load-bearing behaviors, so the gateway is a thin, well-tested
  domain component — pure `core/` logic over an injected clock — rather than a heavy
  bought system.

## Consequences

### Positive
- **Composed 99.99%** from two independent failure domains; no single upstream's uptime
  caps the platform.
- **Cost control**: the bulk of thousands of RPS runs on our own nodes at ~zero marginal
  cost; token buckets shed overflow to managed providers and cap their spend.
- **Lowest steady-state latency** (same-VPC tier 0) and **privacy** (queries stay
  internal) by default.
- **Correctness, not just liveness**: the consistency guard prevents a forked/lagging
  provider from corrupting reorg/confirmation logic; hedging collapses p99 tail without
  doubling steady-state load.
- **Nonce safety**: writes go to exactly one endpoint — no double-broadcast.

### Negative
- **Node operations burden**: syncing, pruning, client upgrades, multi-TB NVMe, archive
  storage, on-call for the fleet.
- **The gateway is a critical path** — its own availability must exceed the SLO it
  delivers (stateless replicas behind an NLB, each with an independent health view).
- **Two cost structures** (fixed fleet + variable managed) to model and tune.

### Mitigations
- ≥ 2 full nodes per chain across AZs so an AZ loss or a node upgrade never zeroes a
  chain; a small erigon archive tier answers reconciliation/backfill off the hot path.
- Gateway replicas are stateless and horizontally scaled; failover policy is fully
  unit-tested (pure `core/` over an injected clock).
- Hedging fires only on stalls (no steady-state doubling); token buckets bound managed
  spend; caching upstream (`gas-oracle` one `feeHistory`/block, `wallet` Redis address
  map) means most reads never reach a node at all.

## Related
- [ADR-0001](0001-event-driven-architecture.md) — the indexer that consumes this RPC feeds the event backbone.
- [ADR-0006](0006-reorg-and-finality-handling.md) — why a *consistent* head matters (reorg/finality correctness).
- [ADR-0009](0009-transaction-batching-and-throughput.md) — broadcast (the write path) and RPS load.
- [ADR-0010](0010-redis-state-and-caching.md) — the upstream caches that keep most reads off the nodes.
- Architecture: [`07-node-infrastructure.md`](../architecture/07-node-infrastructure.md), [`09-high-load.md`](../architecture/09-high-load.md).
</content>
