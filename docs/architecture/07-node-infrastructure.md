# 07 — Node Infrastructure

> The blockchain RPC substrate: self-hosted nodes vs managed providers, how
> `node-gateway` turns a probabilistic multi-vendor substrate into the "four nines"
> of RPC the platform assumes, archive vs full nodes, per-chain topology, and
> capacity for thousands of RPS. Pairs with ADR-`0004-self-hosted-vs-managed-rpc.md`.

Every chain call from `chain-indexer` and `gas-oracle` goes through `node-gateway`,
never directly to a node. The gateway centralises the policy for *which upstream to
trust* and isolates the ones that misbehave — because the indexer must never be
blinded by one bad node, and a forked/lagging provider must never corrupt the
deterministic systems downstream.

## Self-hosted vs managed — the tradeoff

| Dimension | Self-hosted (geth/erigon, bitcoind) on AWS | Managed RPC (Infura / Alchemy / QuickNode) |
|---|---|---|
| **Control** | full: own tracing, debug/archive methods, mempool, custom indexes | constrained to the vendor's method set & rate tiers |
| **Cost** | high fixed (instances + multi-TB NVMe); marginal RPS ~free | low fixed, pay-per-request; expensive at sustained high RPS |
| **Latency** | lowest (same VPC/AZ, no internet hop) | +internet RTT; varies with vendor load |
| **Uptime (single)** | ~99.5% realistically (sync stalls, disk, upgrades) | ~99.9% per vendor SLA |
| **Privacy** | queries never leave our network | vendor sees our address/query patterns |
| **Data depth** | archive state we choose to retain | archive often metered/premium |
| **Operational burden** | high: sync, pruning, upgrades, on-call | near-zero |

**Decision (ADR-0004):** neither alone hits the requirement, so we run **both** and
let the gateway arbitrate. Self-hosted is **tier 0** (preferred: cheapest at our RPS,
lowest latency, private); managed is **tier 1** (spillover and failover). No single
upstream's uptime caps us — the *composed* availability does.

## How node-gateway delivers 99.99%

Availability composes: with a self-hosted tier at ~99.5% and an independent managed
tier at ~99.9%, the probability *both* are simultaneously down is ~`0.005 × 0.001 =
5e-6` → ~**99.999%** theoretical, de-rated to a 99.99% SLO for correlated failures
(shared chain halt, our VPC). The gateway's job is to realise that composition
safely.

```mermaid
flowchart TD
  REQ[JSON-RPC on /rpc/:chain] --> RW{read or write?}

  RW -- write --> WSEL[rank usable endpoints]
  WSEL --> WHAS{any usable?}
  WHAS -- no --> E503[503 NoHealthyEndpoint]
  WHAS -- yes --> WONE[dispatch to single best]
  WONE --> WOK{ok?}
  WOK -- yes --> DONE[return]
  WOK -- no --> WNEXT[record failure · next in order] --> WHAS

  RW -- read --> RSEL[rank usable · self-hosted tier 0 first]
  RSEL --> RHAS{any usable?}
  RHAS -- no --> E503
  RHAS -- yes --> HEDGE[start best attempt]
  HEDGE --> SLOW{returned within hedgeDelay?}
  SLOW -- yes --> DONE
  SLOW -- no --> HEDGE2[also start next-best] --> RACE[first success wins · abort losers] --> DONE

  subgraph perEndpoint["per endpoint, continuously"]
    HC[health probe: head height] --> CB[circuit breaker]
    HC --> CG[consistency guard vs median head]
    TB[token bucket: rate budget]
  end
  CB -. open=unavailable .-> RSEL
  CG -. quarantined .-> RSEL
  TB -. exhausted=unusable .-> RSEL
```

The mechanisms (all in `node-gateway/core/`, pure functions over an injected clock,
so the whole failover policy is unit-tested with no sockets):

- **Tiered failover** (`selection.ts`) — always prefer the lowest tier with a usable
  endpoint; traffic stays on our own nodes until it genuinely can't.
- **Health / recovery** (`healthCheck.ts`) — active head-progress probes; one good
  probe closes a breaker.
- **Circuit breaking** (`circuitBreaker.ts`) — per-endpoint closed/open/half-open.
- **Latency-aware routing** (`ewma.ts`) — EWMA latency + error rate → routing score.
- **Consistency guard** (`consistency.ts`) — quarantine any endpoint whose head
  diverges from the **median** (so one forked/buggy provider can't drag the
  reference); `maxLagBlocks` behind or `maxLeadBlocks` ahead → out of selection until
  it re-converges.
- **Request hedging** (`hedge.ts`) — for idempotent **reads**, fire the next-best
  endpoint if the primary stalls past `hedgeDelayMs`; first to return wins. Collapses
  tail latency and gives free mid-request failover.
- **Rate limiting** (`tokenBucket.ts`) — per-endpoint token bucket protects managed
  providers' caps (and our bill).

**Reads vs writes** is a first-class distinction. Reads (`eth_getLogs`,
`eth_blockNumber`, `getblock`) are idempotent → **hedged**. Writes
(`eth_sendRawTransaction`) go to **exactly one** endpoint and only fail over after a
hard failure — broadcasting one signed tx to several providers is wasteful and
muddies nonce tracking. An endpoint is **usable** only if its breaker permits AND it
is not quarantined AND it has rate budget.

## Failover state, per endpoint

```mermaid
stateDiagram-v2
  [*] --> Healthy
  Healthy --> Quarantined : head off median (> maxLag/maxLead)
  Quarantined --> Healthy : re-converged to median
  Healthy --> BreakerOpen : consecutive failures
  BreakerOpen --> HalfOpen : cooldown elapsed
  HalfOpen --> Healthy : probe succeeds
  HalfOpen --> BreakerOpen : probe fails
  Healthy --> RateLimited : token bucket empty
  RateLimited --> Healthy : tokens refill
  note right of Quarantined
    consistency guard, not the breaker:
    a forked/lagging node is *wrong*, not *down*
  end note
```

A failed probe is the **breaker's** concern; a *diverged head* is the **guard's** —
they are different failure classes (down vs lying) and handled separately.

## Archive vs full nodes

| Need | Node type | Why |
|---|---|---|
| Tip following, deposit detection, broadcast | **full** (pruned state) | only needs recent state + mempool; cheap NVMe footprint |
| Historical balance at height, reorg deep-replay, backfill, recon snapshots | **archive** (erigon) | needs state at arbitrary past heights; multi-TB but answers "balance as of block N" |

Strategy: a **fleet of full nodes** carries the high-RPS hot path (detection,
estimation, broadcast); a **small archive tier** (erigon, far cheaper archive than
geth) answers reconciliation and backfill queries off the hot path. The gateway routes
archive-only methods to the archive tier.

## Per-chain topology

```mermaid
flowchart TB
  subgraph AWS["AWS (multi-AZ VPC)"]
    subgraph ETHc["Ethereum"]
      G1[geth full · AZ-a]
      G2[geth full · AZ-b]
      ERI[erigon archive · AZ-c]
    end
    subgraph BTCc["Bitcoin"]
      B1[bitcoind full · AZ-a]
      B2[bitcoind full · AZ-b]
    end
    subgraph L2["BSC / Polygon"]
      P1[full · AZ-a]
      P2[full · AZ-b]
    end
    NG[node-gateway<br/>:8081 · stateless replicas]
  end
  subgraph MANAGED["Managed (tier 1)"]
    INF[Infura]
    ALC[Alchemy]
    QN[QuickNode]
  end

  G1 & G2 & ERI & B1 & B2 & P1 & P2 --> NG
  INF & ALC & QN -. failover/spillover .-> NG
  NG --> IDX[chain-indexer]
  NG --> GAS[gas-oracle]
  NG --> ORCH[orchestrator broadcast]
```

Per chain: **≥ 2 full nodes across AZs** (so an AZ loss or a node upgrade never
zeroes a chain) plus **≥ 1 managed provider** as an independent failure domain. EVM
chains add an archive node; high-reorg chains (BSC, Polygon — see the indexer
finality table) lean harder on multiple independent heads for the consistency guard.

## Capacity for thousands of RPS

Where RPC load concentrates: `eth_getLogs` per block, balance reads, fee history,
broadcast. Sizing:

| Lever | Effect |
|---|---|
| Self-hosted marginal RPS ≈ free | the fleet absorbs sustained thousands of RPS that would be ruinous metered |
| Gateway stateless replicas | scale horizontally behind an NLB; each holds its own health view |
| Hedging | collapses p99 tail without doubling steady-state load (only fires on stalls) |
| Token buckets | cap managed-provider spend; shed overflow to self-hosted |
| Caching upstream (gas-oracle, wallet) | one `feeHistory`/block, Redis address map → most reads never reach a node |
| Connection pooling / keep-alive to nodes | avoids per-request TCP/TLS setup at high RPS |

The intent: keep the **bulk of thousands of RPS on our own nodes at ~zero marginal
cost and lowest latency**, using managed providers as an insurance policy that the
gateway engages automatically — never as the steady-state workhorse.

## Cross-links

- The gateway as a service → [`04-microservices.md`](04-microservices.md)
- Read-path performance & caching → [`09-high-load.md`](09-high-load.md)
- Who consumes RPC (indexer, gas-oracle) → [`02-business-processes.md`](02-business-processes.md)
- ADR: `0004-self-hosted-vs-managed-rpc.md`
