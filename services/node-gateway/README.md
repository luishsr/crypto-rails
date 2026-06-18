# node-gateway

The **RPC abstraction layer** for Crypto Rails. Every chain call from the indexer
and gas-oracle goes through here, not directly to a node. It load-balances our
**self-hosted** nodes and fails over to **managed providers** (Infura / Alchemy /
QuickNode) to deliver the "four nines" of RPC uptime the rest of the platform
assumes — behind a single JSON-RPC proxy on **:8081**.

> Why a gateway at all? Because the indexer must never be blinded by one bad
> node. A provider can lag, fork, rate-limit, or die; centralising the policy for
> *which* upstream to trust — and isolating the ones that misbehave — is what
> keeps a probabilistic, multi-vendor RPC substrate from corrupting the
> deterministic systems downstream.

See **[docs/adr/0004](../../docs/adr/0004-self-hosted-vs-managed-rpc.md)** for the
self-hosted-vs-managed tradeoff this design implements.

## What it does

| Concern | Mechanism | File |
|---|---|---|
| Tiered failover | self-hosted (tier 0) preferred; managed (tier 1) as spillover | `core/selection.ts` |
| Health / recovery | active head-progress probes; one good probe closes a breaker | `io/healthCheck.ts` |
| Circuit breaking | per-endpoint closed/open/half-open breaker | `core/circuitBreaker.ts` |
| Latency-aware routing | EWMA latency + error rate → routing score | `core/ewma.ts`, `core/selection.ts` |
| Consistency guard | quarantine providers whose head diverges from the median | `core/consistency.ts` |
| Request hedging | second attempt after a delay for reads; first to return wins | `core/hedge.ts` |
| Rate limiting | per-endpoint token bucket (protects managed-provider caps) | `core/tokenBucket.ts` |

Everything in `core/` is a **pure function over an injected clock**, so the whole
failover policy is unit-tested deterministically with no sockets
(`test/selection.test.ts`). `io/` holds the stateful runtime and transport.

## Failover decision tree

```mermaid
flowchart TD
  REQ[JSON-RPC request on /rpc/:chain] --> RW{read or write?}

  RW -- write --> WSEL[rank usable endpoints]
  WSEL --> WHAS{any usable?}
  WHAS -- no --> E503[503 NoHealthyEndpoint]
  WHAS -- yes --> WDISP[dispatch to single best]
  WDISP --> WOK{ok?}
  WOK -- yes --> DONE[return result]
  WOK -- no --> WNEXT[record failure · try next in order] --> WHAS

  RW -- read --> RSEL[rank usable endpoints<br/>self-hosted first]
  RSEL --> RHAS{any usable?}
  RHAS -- no --> E503
  RHAS -- yes --> HEDGE[start best attempt]
  HEDGE --> SLOW{returned within hedgeDelay?}
  SLOW -- yes --> DONE
  SLOW -- no --> HEDGE2[also start next-best attempt] --> RACE[first success wins · abort losers] --> DONE

  subgraph perEndpoint["per endpoint, continuously"]
    HC[health probe head height] --> CB[breaker: open on failures]
    HC --> CG[consistency guard: quarantine if head off median]
  end
  CB -. unavailable .-> RSEL
  CG -. quarantined .-> RSEL
  CB -. unavailable .-> WSEL
```

An endpoint is **usable** only if its breaker permits a request AND it is not
quarantined AND it has rate-limit budget. Selection always prefers the lowest
tier that still has a usable endpoint, so traffic stays on our own nodes until it
genuinely can't.

## Reads vs writes

- **Reads** (`eth_getLogs`, `eth_blockNumber`, `getblock`, …) are idempotent, so
  they are **hedged**: if the primary stalls past `hedgeDelayMs` we also fire the
  next-best endpoint and take whichever returns first. This collapses tail
  latency and gives free failover mid-request.
- **Writes** (`eth_sendRawTransaction`, …) are dispatched to **exactly one**
  endpoint and only fail over after a hard failure. Broadcasting the same signed
  tx to several providers is wasteful and muddies nonce tracking, so writes never
  hedge.

## Consistency guard

Load-balancing is only safe if every provider shares one reality. Each health
pass compares reported head heights; consensus is the **median** (so a single
forked/buggy provider can't drag the reference), and any endpoint more than
`maxLagBlocks` behind or `maxLeadBlocks` ahead is quarantined out of selection
until it re-converges. A failed probe is the breaker's concern, not the guard's.

## API

```
POST /rpc/:chain     body = JSON-RPC 2.0 request   → proxied JSON-RPC response
                                                      (503 if no healthy upstream)
GET  /health         → { status, chains[].endpoints[]{ breaker, quarantined,
                          head, latencyMs, errorRate, usable } }
```

## Run

```bash
npm run build -w @crypto-rails/node-gateway
npm test  -w @crypto-rails/node-gateway   # vitest: selection / breaker / guard
PORT=8081 node services/node-gateway/dist/src/index.js
```

Endpoint URLs and provider keys come from env (`ETH_SELF_1`, `ETH_ALCHEMY`,
`BTC_SELF_1`, …); see `src/config.ts`.
