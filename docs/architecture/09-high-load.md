# 09 — High Load, Throughput & Performance

> Where load concentrates, the targets, and the concrete strategies that hit them —
> transaction batching, caching, UTXO management, partitioning, backpressure,
> connection pooling, and the Node.js runtime discipline (event loop, memory, worker
> threads) that a TypeScript-heavy crypto platform lives or dies by.

## Targets

| Path | Target | Bound by |
|---|---|---|
| `wallet.ResolveAddress` (indexer hot path) | **thousands of RPS**, p99 < 5 ms | Redis cache hit |
| `gas-oracle /evm/estimate` | thousands of RPS, p99 < 20 ms | Redis cache (one `feeHistory`/block) |
| `node-gateway` reads | thousands of RPS, p99 < 150 ms | upstream node + hedging |
| `ledger.PostTransaction` / `Reserve` | hundreds–low-thousands TPS, p99 < 25 ms | single ACID writer + pool |
| Withdrawal payouts | high sustained rate via **batching** | one hot key, amortised per-tx cost |
| Saga consume lag | < 1 s p95 | Kafka partitions × consumer instances |

## Where load concentrates

```mermaid
flowchart LR
  CHAIN[(chains)] --> NG[node-gateway<br/>reads hedged · pooled]
  NG --> IDX[chain-indexer<br/>per-block log scan]
  IDX -->|ResolveAddress<br/>1 per output| WAL[wallet<br/>Redis map]
  IDX -->|facts| K{{Kafka<br/>24 partitions}}
  K --> ORCH[crypto-orchestrator<br/>saga + batcher]
  ORCH -->|estimate| GAS[gas-oracle<br/>Redis fee cache]
  ORCH -->|Reserve/Commit| LED[(ledger<br/>pool + replicas)]
  ORCH -->|batched broadcast| NG
  LED -->|GetBalance| RR[(read replicas)]
```

Three hot spots dominate: **(1) indexing** — every output of every block is screened;
**(2) address resolution** — one reverse lookup per candidate output, at block-scan
rate × many chains; **(3) balance reads** — `GetBalance` on every UI refresh and saga
step. Each gets a dedicated strategy below.

## Strategy 1 — Redis hot-path caching (address resolution)

`ResolveAddress` is the highest-RPS call in the system. It is served from a **Redis
`address→{userId,asset,kind}` map**, backed by Postgres. The indexer screens every
output against it; a miss returns `user_id=""` (*not ours*) without an error. Cache is
populated on `DeriveDepositAddress` and warmed on boot, so the steady-state hit rate
is ~100% and Postgres is touched only for genuinely new addresses. Same pattern for
`gas-oracle`: one `eth_feeHistory` per block is cached (TTL < 1 block) and serves
*every* withdrawal estimate in that block.

## Strategy 2 — Transaction batching (withdrawal throughput)

A single hot key can only advance one nonce at a time; naively that caps payout rate.
`crypto-orchestrator/src/core/batcher.ts` aggregates outbound EVM transfers / UTXO
payouts within a window into batched transactions (multicall / batched outputs),
amortising the fixed per-tx cost — EVM's 21,000-gas base + one nonce + one broadcast
round-trip; UTXO's input + overhead vBytes — across **N** payouts.

```mermaid
flowchart LR
  P[payout requests] --> Q[window queue<br/>maxQueueDepth]
  Q -->|window closes / size hit| B[build batch<br/>multicall / N outputs]
  B --> S[single Sign]
  S --> BC[single broadcast<br/>one nonce]
  Q -. full .-> BP[submit awaits free slot<br/>backpressure to producers]
  B -. maxInFlightBatches .-> BP
```

**Backpressure is built in:** `maxInFlightBatches` caps concurrent flushes and
`maxQueueDepth` makes `submit()` *await* a free slot — so a slow chain applies
backpressure to producers instead of growing memory unboundedly (a critical Node.js
discipline; see §6).

## Strategy 3 — UTXO management

Each spent input adds vBytes (fee) and consumes a coin. `gas-oracle` coin selection
(`coinSelect.ts`) runs **branch-and-bound for a changeless solution first** (cheaper,
doesn't bloat the UTXO set), falling back to greedy knapsack with dust-aware change.
At payout scale this keeps the UTXO set small and fees low; batching outputs across
payouts further amortises input cost. All sat math is integer (decimal strings on the
wire — large sat values overflow float64).

## Strategy 4 — Gas estimation caching

EIP-1559's next-block base fee is already known from `eth_feeHistory`; we anchor on it
and cache per chain for < 1 block. The spike guard caps the base component at
`median(recentBase) × surgeCap` before applying headroom, so a transient spike block
doesn't blow up every quote — the cache serves a *stable* estimate to all concurrent
withdrawals without re-hitting a node.

## Strategy 5 — Partitioning, read replicas, connection pooling

- **Kafka partitioning/sharding.** Saga topics are 24 partitions keyed by `userId`;
  consumer parallelism scales to the partition count while a single user's saga stays
  serial (correctness). User cardinality ≫ 24 spreads load evenly. See
  [`05-event-processing.md`](05-event-processing.md).
- **Read replicas.** `GetBalance` (read-heavy, derived by `SUM`) is served from
  Postgres **read replicas**; the single primary is reserved for the linearizable
  write path (`PostTransaction`/`Reserve`). Eventual-consistency lag on replicas is
  acceptable for *display*; saga decisions that need authority hit the primary.
- **Connection pooling to Postgres.** A bounded pool (pgx pool / PgBouncer) caps
  concurrent connections so a load spike can't exhaust Postgres backends; pool
  saturation surfaces as backpressure, not a database meltdown. The ledger's writes
  serialize on unique indexes + `SELECT … FOR UPDATE` regardless, so the pool size is
  tuned to the write concurrency the disk sustains.
- **Sharding path (later).** The ledger can shard by `asset` or `owner_id` range —
  cross-asset transactions are rare, so most transactions stay single-shard.

## Strategy 6 — Node.js runtime discipline

The async services are Node.js/TypeScript; a custodian cannot afford an event-loop
stall or an OOM. The JD calls this out explicitly, and the codebase is built for it.

```mermaid
flowchart TD
  REQ[high-RPS reads] --> EL[single-threaded event loop]
  EL -->|I/O: Redis, PG, RPC| NONBLOCK[async/await · non-blocking]
  EL -->|CPU: ECDSA, hashing, RLP| WORKERS[worker_thread pool]
  NONBLOCK --> RESP[response]
  WORKERS --> RESP
  EL -. never .-> SYNC[sync crypto / JSON.parse of huge blobs / busy loops]
  classDef bad fill:#fee,stroke:#b00
  class SYNC bad
```

- **Never block the event loop.** All hot-path work is I/O-bound (Redis/PG/RPC) and
  fully `async`. No synchronous crypto, no unbounded `JSON.parse` of multi-MB block
  responses on the loop, no CPU busy-loops. One blocked tick stalls *every* in-flight
  request on that instance.
- **Worker threads for CPU.** Signature verification, hashing, RLP/UTXO serialization
  — anything CPU-bound — runs on a `worker_threads` pool so the loop stays free to
  service I/O. (The signer's heavy MPC/ECDSA math is exactly this class of work.)
- **Memory & GC.** Bounded queues (`maxQueueDepth`, `maxInFlightBatches`) and
  streaming over buffering keep heap flat under load; backpressure prevents the
  classic Node failure where an unbounded in-memory queue grows until V8 OOMs.
  Long-lived caches live in **Redis**, not the process heap, so they don't fight the
  GC or bloat RSS. Watch `--max-old-space-size` headroom and avoid large
  closure-captured buffers in hot paths.
- **Horizontal over vertical.** Each Node instance owns one loop; throughput scales by
  adding stateless replicas behind Kafka partitions / the gateway NLB, not by
  fattening a single process.

## Capacity math & benchmarks

Illustrative sizing (targets to validate under load test, not measured guarantees):

| Component | Unit | Per-instance | To reach target | Notes |
|---|---|---|---|---|
| `wallet.ResolveAddress` | Redis GET | ~50k ops/s | 1–2 instances | cache hit; PG only on cold miss |
| `gas-oracle /estimate` | cache hit | ~20k RPS | 1 instance | 1 `feeHistory`/block upstream |
| `node-gateway` reads | hedged proxy | ~5k RPS | N replicas + node fleet | self-hosted marginal RPS ≈ free |
| `ledger.PostTransaction` | ACID write | hundreds–low-thousands TPS | primary + tuned pool | bound by fsync/disk, not CPU |
| Withdrawal payouts | batched | N payouts / batch / nonce | 1 hot key | batching is the multiplier |
| Saga consume | partitioned | per-partition serial | ≤ 24 instances | lag < 1 s p95 |

**Load-test plan:** replay 30 d of `chain.deposit.*` from Kafka (retention exists for
exactly this) to drive the indexer/orchestrator at production fan-out; synthetic
withdrawal storms to exercise the batcher + backpressure; soak tests to catch heap
growth and event-loop lag (`perf_hooks` monitorEventLoopDelay) regressions.

## Cross-links

- RPC capacity & hedging → [`07-node-infrastructure.md`](07-node-infrastructure.md)
- Partitioning & consumer lag → [`05-event-processing.md`](05-event-processing.md)
- Service scaling models & SLOs → [`04-microservices.md`](04-microservices.md)
- The batcher & sagas in context → [`02-business-processes.md`](02-business-processes.md)
- ADRs: `0004-self-hosted-vs-managed-rpc.md`, `0005-double-entry-ledger-postgres.md`
