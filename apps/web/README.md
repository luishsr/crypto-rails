# Operations console (`@crypto-rails/web`)

A Next.js (App Router) operations console for the Crypto Rails platform, plus a
thin **backend-for-frontend** (BFF) that talks to the live services.

## What it does

| Page | Reads | Writes |
|---|---|---|
| Overview | service health, balances, **live SSE event feed** | — |
| Accounts | ledger balances | provision wallet (ledger + wallet svc) |
| Deposit | live deposit events, balance | send on-chain deposit (faucet → deposit addr) |
| Withdraw | live saga events, balance | publish `withdrawal.requested` to Kafka |
| Custody | signing policies + approvals audit | — |
| Network | node-gateway provider pool + gas market | — |

## How it talks to the platform

The BFF (`app/api/*`) is the only part that reaches backend services — pages call
the BFF, never the services directly. It uses the **same surfaces everything else
does**: the gRPC (HTTP-shim) endpoints of ledger/wallet/signing/gas-oracle/
node-gateway, viem against the EVM node, and the Kafka topics (`kafkajs`). The
live feed is an SSE stream (`/api/events/stream`) backed by a per-connection
Kafka consumer.

Service locations are env-configured (`lib/config.ts`); defaults target the
docker-compose service names.

## Run

In the full stack it is the `web` service — `make up`, then
**http://localhost:3000**.

For host-based development with hot reload:

```bash
# publish the otherwise-internal services on host ports
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.dev.yml up -d
cd apps/web && cp .env.example .env.local && npm install && npm run dev
```

> Note: this app has its own `package.json` / lockfile and is **not** part of the
> backend npm workspace (Next.js needs its own toolchain config).
