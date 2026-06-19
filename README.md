# Crypto Rails

**An event-driven crypto custody & settlement platform that bridges a synchronous
Go banking core with asynchronous blockchains.**

> Reference architecture for the kind of system a neobank needs to let users
> hold, receive, and send crypto safely at scale — sitting at the intersection
> of a fiat core-banking ledger, crypto rails, and multiple blockchains.
> Polyglot (Go · TypeScript · Solidity), fully documented, and runnable locally.

<p align="center"><em>
Go double-entry ledger · Kafka event backbone · reorg-safe EVM+UTXO indexing ·
MPC/HSM tiered custody · saga orchestration · gRPC/Protobuf contracts ·
12 ADRs · 9 architecture docs
</em></p>

<p align="center">
  <img src="docs/diagrams/system-architecture.png" alt="Crypto Rails — full system architecture: external actors, blockchains, Solidity contracts, RPC layer, async TypeScript services, isolated MPC/HSM custody, Go ledger, and the Kafka backbone with Postgres/Redis/data lake" width="100%">
  <br><sub>Every component in one view — <a href="docs/diagrams/system-architecture.md">source &amp; legend</a></sub>
</p>

---

## The core problem

Banking is **synchronous and strongly consistent** — a money movement is an ACID
transaction that either commits or doesn't, and the balance is authoritative the
instant it returns. Blockchains are **asynchronous and only probabilistically
final** — a transfer is "done" only after enough confirmations, and a reorg can
un-happen it. Crypto Rails is the orchestration layer that lets these two worlds
cooperate without either corrupting the other.

**Guiding rule:** the **ledger** (synchronous, Go) is the source of truth for
*value*; the **chain** (asynchronous, observed in TypeScript) is the source of
truth for *facts*. Events flow chain → orchestrator → ledger, and value never
moves on a single unconfirmed signal.

## Architecture at a glance

```mermaid
flowchart LR
  subgraph chains["Blockchains"]
    EVM[(EVM<br/>ETH·BSC·Polygon)]
    UTXO[(UTXO<br/>BTC·LTC)]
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

> The diagram above is the simplified view. The **single canonical diagram of
> every component** — actors, chains, contracts, RPC, services, custody, stores —
> is in **[`docs/diagrams/system-architecture.md`](docs/diagrams/system-architecture.md)**.
> Container/context diagrams and the two core flows (deposit, withdrawal saga)
> are in **[`docs/architecture/00-overview.md`](docs/architecture/00-overview.md)**.

## Services

| Service | Lang | Posture | Responsibility |
|---|---|---|---|
| [`ledger-core`](services/ledger-core) | Go | sync gRPC | Immutable double-entry ledger; the value source of truth |
| [`signing-service`](services/signing-service) | TS | sync gRPC + async | Key custody (MPC/HSM), policy engine, hot/warm/cold tiers |
| [`wallet`](services/wallet) | TS | sync gRPC | Address derivation (xpub, no keys), address→user resolution |
| [`crypto-orchestrator`](services/crypto-orchestrator) | TS | async Kafka | Deposit/withdrawal **sagas**; bridges events ↔ ledger gRPC |
| [`chain-indexer`](services/chain-indexer) | TS | async Kafka | EVM+UTXO ingestion: reorgs, confirmations, dropped tx |
| [`node-gateway`](services/node-gateway) | TS | sync RPC | Self-hosted node pool + Infura/Alchemy/QuickNode failover |
| [`gas-oracle`](services/gas-oracle) | TS | sync HTTP | EIP-1559 fee estimation + UTXO coin selection |

Backbone: **Redpanda/MSK** (Kafka API) · **PostgreSQL** (immutable ledger) ·
**Redis** (hot state) · **Solidity** contracts ([`contracts/`](contracts)).

## How this maps to the role (scope coverage)

Every responsibility and requirement maps to a concrete, reviewable artifact:

| Scope item | Where it lives |
|---|---|
| Event-driven bridge: sync fiat ↔ async chains | [`crypto-orchestrator`](services/crypto-orchestrator) sagas + Kafka [event registry](packages/events/src/topics.ts) + [ADR-0001](docs/adr/0001-event-driven-architecture.md) |
| Documentation (capabilities→processes→objects→services→events→data lake) | [`docs/architecture/01`–`06`](docs/architecture) |
| Architectural Decision Records | [12 ADRs](docs/adr) |
| High-load: batching, gas estimation, UTXO management | [`gas-oracle`](services/gas-oracle) · orchestrator batcher · [ADR-0009](docs/adr/0009-transaction-batching-and-throughput.md) · [`09-high-load.md`](docs/architecture/09-high-load.md) |
| Node infra: self-hosted vs RPC, 99.99% uptime | [`node-gateway`](services/node-gateway) · [`07-node-infrastructure.md`](docs/architecture/07-node-infrastructure.md) · [ADR-0004](docs/adr/0004-self-hosted-vs-managed-rpc.md) |
| Cross-team gRPC/Protobuf contracts | [`proto/`](proto) + [buf](buf.yaml) governance · [ADR-0008](docs/adr/0008-grpc-protobuf-contracts.md) |
| Security: hot/warm/cold, MPC/HSM, signing fail-safes | [`signing-service`](services/signing-service) · [`08-security-wallets.md`](docs/architecture/08-security-wallets.md) · [ADR-0002/0003/0011](docs/adr) |
| Chain reorgs, dropped tx, gas spikes | [`chain-indexer`](services/chain-indexer) reorg engine · [ADR-0006](docs/adr/0006-reorg-and-finality-handling.md) |
| PostgreSQL immutable ledger + ACID; Redis state | [`ledger-core`](services/ledger-core) · [`deploy/postgres/init.sql`](deploy/postgres/init.sql) · [ADR-0005/0010](docs/adr) |
| EVM + UTXO mechanics (finality, mempool) | [`chain-indexer`](services/chain-indexer) adapters + per-asset finality table |
| MPC / HSM custody | [`signing-service`](services/signing-service) MPC (threshold ECDSA) + HSM backends |
| Solidity literacy (ERC-20 / ERC-721) | [`contracts/`](contracts): ERC-20+permit, ERC-721, CREATE2 deposit forwarder, batch disburser |
| Node.js internals / event loop under load | [`09-high-load.md`](docs/architecture/09-high-load.md) (event-loop discipline, worker threads for crypto, backpressure) |
| Golang concurrency + gRPC interfaces | [`ledger-core`](services/ledger-core) (goroutine-safe ledger, gRPC contract) |

## Run it (real end-to-end, on a local EVM devnet)

The stack is **fully runnable**. `make up` builds and starts everything —
including a local Ethereum devnet (Foundry **anvil**) — and `make demo` drives a
**real on-chain deposit and a real signed withdrawal** through the live services.

```bash
# Prereqs: Docker + Node 20/22. (Go 1.25 / solc / buf only for the inner-loop targets.)
npm install          # deps for the demo driver
make up              # build + start anvil, Redpanda, Postgres, Redis, all 8 services
make demo            # real deposit + withdrawal walkthrough (see below)

make logs            # tail all services   ·   http://localhost:8080  (Kafka console)
make down            # tear everything down
```

What `make demo` does, all against the live stack:

```
[1] Provision the user's ledger wallet          acct:user_xxx:ETH
[2] Derive a per-user deposit address            wallet xpub, m/44'/60'/0'/0/n
[3] Send a REAL 1 ETH deposit on anvil           tx mined on chain
[4] Indexer detects → orchestrator credits       ledger available = 1 ETH
[5] Request a 0.4 ETH withdrawal                  publish withdrawal.requested
[6] reserve → sign (hot MPC) → broadcast → commit signed by the omnibus hot key
[7] Verify                                        recipient +0.4 ETH on-chain;
                                                  ledger available = 0.59998 ETH
```

The withdrawal is signed by the signing-service's **threshold-ECDSA hot key** and
the broadcast transaction **recovers to the omnibus hot address on-chain** — the
custody → signing → settlement path is genuine, not mocked. UTXO chains remain
covered by unit tests; the live demo path is EVM.

> **Devnet shortcuts** (clearly marked, demo-only): finality is lowered to 2
> confirmations (`FINALITY_ETHEREUM`) so the flow completes in seconds, and the
> hot MPC key is seeded from anvil's funded account #0 (`SIGNING_HOT_KEY`) so
> withdrawals come from a funded, recoverable address. Production sets neither.

## Operations console

`make up` also serves a polished **operations console** (Next.js) at
**http://localhost:3000** — drive the whole platform from a browser and watch it
work in real time.

![Operations console — overview](docs/screenshots/overview.png)

- **Overview** — custodied / in-flight / pending totals, per-service health
  (sync + async), and a **live event feed** streamed from the Kafka backbone over
  SSE.
- **Accounts** — provision customer wallets and see balances (available /
  reserved / pending) update live.
- **Deposit** — send a real on-chain deposit and watch it move *detected →
  pending → confirmed → spendable*.
- **Withdraw** — submit a withdrawal and watch the **saga timeline** (reserve →
  sign → broadcast → commit) advance from live events, with the on-chain tx hash.
- **Custody** — hot/warm/cold tiers, signing-policy caps & fail-safes, and the
  approvals audit log.
- **Network** — the node-gateway provider pool (self-hosted + managed failover,
  circuit-breaker state) and the live EIP-1559 fee market.

The console is a thin **backend-for-frontend**: its API routes call the same gRPC
(HTTP-shim) service endpoints and produce/consume the same Kafka topics the rest
of the platform uses — no special backdoors. Source: [`apps/web`](apps/web).

## Customer portal (internet banking)

`make up` also serves a customer-facing **internet-banking portal** (Next.js) at
**http://localhost:3200** — the retail experience on top of the same platform.

![Customer portal — dashboard](docs/screenshots/portal-home.png)

- **Wallet & deposits** — balance, deposit address, receive crypto on-chain.
- **Payments** — pay another member **instantly and free** (one ledger transfer),
  or send to any `0x` address (the withdrawal saga).
- **Loans** — borrow to your wallet instantly, watch interest accrue, repay part
  or in full.
- **Savings & investments** — open positions (4.5–11.2% APY) and watch the yield
  accrue live; redeem back to your wallet anytime.
- **Activity** — a grouped history of every movement.

Every banking product is modelled as **proper double-entry postings** against the
ledger (loans/savings move value to/from a treasury pool; interest flows through
a bank-income account) — balances are always read from the ledger, so nothing
drifts. Product state lives in Redis. Source: [`apps/portal`](apps/portal).

> Demo accrual is accelerated (`YIELD_SECONDS_PER_YEAR`, ~1 year per 10 min) so
> interest is visible while you watch; production accrues in real time.

Per-language inner loop:

```bash
make go-build go-test        # Go ledger-core (double-entry, idempotency, race)
make ts-typecheck            # all TypeScript services
make contracts-build         # compile Solidity with solc
make proto-lint              # lint + breaking-change check the contracts
```

## Repository layout

```
proto/                gRPC/Protobuf contracts (the cross-team API surface)
packages/events/      Kafka event registry: envelope, topics, payload schemas
services/
  ledger-core/        Go — immutable double-entry ACID ledger
  crypto-orchestrator/ TS — deposit & withdrawal sagas
  chain-indexer/      TS — reorg-safe EVM + UTXO ingestion
  node-gateway/       TS — RPC failover (self-host + managed providers)
  signing-service/    TS — MPC/HSM custody + policy engine
  gas-oracle/         TS — EIP-1559 + UTXO coin selection
  wallet/             TS — address derivation & resolution
apps/web/             Next.js operations console + backend-for-frontend
apps/portal/          Next.js customer portal (internet banking)
contracts/            Solidity — ERC-20/721, deposit forwarder, batch disburser
docs/architecture/    00-overview … 09-high-load (+ diagrams)
docs/adr/             12 Architecture Decision Records
deploy/               docker-compose, Postgres schema
scripts/              seed + e2e walkthrough
```

## Documentation

- **Start here** — [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): one
  comprehensive document covering the whole architecture, every building block,
  the decisions and their trade-offs, known limitations, and a roadmap of
  features & improvements.
- **Architecture** — [`docs/architecture/`](docs/architecture): system overview,
  business capabilities, processes, domain objects, microservices, event
  processing, data lake, node infrastructure, security/wallets, high-load.
- **Decisions** — [`docs/adr/`](docs/adr): why event-driven, custodial-vs-non,
  MPC-vs-HSM, self-hosted-vs-managed RPC, the ledger model, reorg handling,
  idempotency/exactly-once, gRPC contracts, batching, Redis state, signing
  policy, and the polyglot monorepo.

## Design principles (binding across the repo)

1. **Money is never a float** — integer minor units + asset + scale (wei is a
   decimal string; it overflows `int64`/`float64`).
2. **At-least-once everywhere** — every state mutation is idempotent on a key
   derived deterministically from the triggering fact.
3. **Events are past-tense facts; commands are gRPC** or `*.requested` topics.
4. **Per-partition ordering is the only ordering** — topics keyed by the entity
   whose order matters (usually `userId`).
5. **The signer owns keys *and* policy** — compromise of orchestration ≠ ability
   to withdraw.
6. **Finality is per-asset config**, not a global constant.

## Verification status

| Component | Tooling | Status |
|---|---|---|
| **End-to-end stack** | `make up && make demo` | ✅ real on-chain deposit + signed withdrawal, ledger balanced |
| `ledger-core` | `go build` · `go test -race` | ✅ green, zero third-party deps |
| Solidity contracts | `solc 0.8.35` · `forge test` | ✅ compiles · 7/7 tests pass |
| TS services | `tsc` (strict) · `vitest` | ✅ typecheck clean · pure cores executed green |
| Proto contracts | `buf lint` | ✅ |

> **Showcase note on offline stubs.** The repo is built to compile and test with
> **no network access**, so a few production integrations are represented by
> clearly-commented stand-ins behind the *real* interfaces: gRPC transports use
> generated stubs in CI (`make proto`) but hand-written mirrors offline; the MPC
> signer performs genuine threshold-ECDSA share math but the cluster is
> in-process; wallet address derivation uses the real BIP44 paths with a
> deterministic curve stand-in. Every such boundary is marked in code and named
> in the relevant README/ADR. The architecture, contracts, and logic are real.

## License

MIT — this is a portfolio / reference project.
