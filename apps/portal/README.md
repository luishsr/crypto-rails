# Customer portal (`@crypto-rails/portal`)

The retail-facing **internet banking** app for Crypto Rails: deposits, payments,
withdrawals, loans, and savings & investments — for end customers, as opposed to
the operator-facing [ops console](../web).

## Features

| Area | What the customer can do | How it's backed |
|---|---|---|
| **Wallet / Deposit** | See balance, deposit address; receive crypto | on-chain deposit → indexer → ledger credit |
| **Payments** | Pay another member instantly & free; or send to a crypto address | internal: one ledger transfer · external: withdrawal saga |
| **Withdraw** | Send to any `0x` address | publishes `withdrawal.requested` |
| **Loans** | Borrow to wallet instantly; interest accrues; repay (part or full) | double-entry vs the lending pool; interest → bank income |
| **Savings & Investments** | Open positions (4.5–11.2% APY); yield accrues live; redeem | principal moves to the pool; yield paid from bank income |
| **Activity** | Full, grouped history of every movement | per-customer log |

## How it's backed — real double-entry

The portal is a **backend-for-frontend**. Every product is modelled as proper
double-entry postings against `ledger-core` (no shadow balances):

- **Loan disbursement** — credit customer, debit the lending pool (`sys:SUSPENSE`).
- **Loan repayment** — debit customer; credit principal back to the pool and
  interest to bank income (`sys:FEEINC`).
- **Invest** — move funds from the wallet into the pool; **redeem** returns
  principal from the pool plus accrued yield paid from bank income.
- **Member payment** — a single debit/credit between two customer accounts.
- **Withdraw** — the standard withdrawal saga over Kafka.

Product metadata (loans, positions, activity, customer profiles) lives in
**Redis**; balances are always read from the ledger, so the two never drift.

> **Demo accrual** is accelerated (`YIELD_SECONDS_PER_YEAR`, default 600 → one
> year per ten minutes) so interest/yield is visible while you watch. Production
> accrues in real time.

Auth is a lightweight cookie session (enter a name; the account is provisioned on
first sign-in) — enough to demo per-customer experiences, not a real IdP.

## Run

In the full stack it is the `portal` service — `make up`, then
**http://localhost:3200** (override with `PORTAL_PORT`).

```bash
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.dev.yml up -d
cd apps/portal && cp ../web/.env.example .env.local && npm install && npm run dev   # host dev (needs Redis published)
```

Like the ops console, this app has its own `package.json`/lockfile and is not part
of the backend npm workspace.
