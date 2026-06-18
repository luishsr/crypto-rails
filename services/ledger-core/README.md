# ledger-core

The **synchronous, immutable, double-entry, ACID ledger** for Crypto Rails — the
source of truth for *value*. Every other service is eventually consistent; this
one is not. The moment money changes hands, it is recorded here, atomically and
exactly once, or it does not happen at all.

It is the Go core-banking component that the (TypeScript) crypto world calls over
gRPC. It bridges fiat and crypto sub-ledgers **identically**: USD cents, BTC
satoshi, and ETH wei are all just integer minor units of an asset.

> **Production transport is gRPC** (`cryptorails.ledger.v1.LedgerService`,
> generated from [`proto/ledger/v1/ledger.proto`](../../proto/ledger/v1/ledger.proto)).
> This repository is built to compile **with no network access**, so it depends
> on **only the Go standard library**: the gRPC/protobuf and Postgres-driver
> codegen is replaced by hand-written domain types and a `net/http`+JSON shim
> around the *same* handlers. The part that matters — the double-entry core in
> [`internal/ledger`](internal/ledger) — is identical on both paths.

---

## The double-entry model

Accounting's conservation law: **value is never created or destroyed, only
moved.** Every transaction is a set of *postings* (legs) that must **net to zero
per asset**. Sign convention (ADR-0005): **credits are positive, debits are
negative.**

A deposit of $5.00 to a customer:

| Account                       | Amount (USD minor units) |
| ----------------------------- | -----------------------: |
| `SUSPENSE` (incoming)         |                     `-500` |
| `USER_WALLET` (the customer)  |                     `+500` |
|                               | **`0`** ✅ |

If the legs do not sum to zero, the transaction is **rejected** (`ErrUnbalanced`
→ gRPC `INVALID_ARGUMENT`). This is enforced **twice**: in the Go service
*before* persistence, and again in PostgreSQL as a `DEFERRABLE INITIALLY
DEFERRED` constraint trigger that fires at `COMMIT`. It is mathematically
impossible to commit money into existence.

**Balances are never stored** — they are always derived by summing the immutable
postings. A cached balance is a bug waiting to drift; a `SUM` over an append-only
journal cannot.

### Accounts (`AccountType`)

`USER_WALLET` (our liability to the customer), `OMNIBUS_HOT` / `OMNIBUS_COLD`
(pooled custody assets we control), `FEE_INCOME` (revenue), `NETWORK_FEE` (gas
expense), `IN_FLIGHT` (value committed to chain but not yet final), `SUSPENSE`
(unreconciled). User wallets are provisioned out-of-band; treasury/system
accounts are auto-provisioned per asset by the ledger with deterministic ids
(`sys:HOT:ETH`).

### Append-only / immutability

Transactions and postings are **never updated or deleted**. A mistake is fixed by
appending a **compensating transaction** that reverses it, so the audit trail
shows *what happened and what corrected it*. The database blocks `UPDATE`/`DELETE`
on both tables with a trigger — even an operator with table access cannot rewrite
history.

---

## The reservation state machine (two-phase withdrawal)

A withdrawal must never double-spend a balance while an on-chain transaction is
pending and only *probabilistically* final. So funds are **reserved** before
anything touches the chain, then **committed** on finality or **released** on
failure.

```mermaid
stateDiagram-v2
    [*] --> OPEN: Reserve(principal + maxNetworkFee)<br/>debit USER_WALLET, credit IN_FLIGHT

    OPEN --> COMMITTED: CommitReservation(actualFee, txHash)<br/>IN_FLIGHT → OMNIBUS_HOT + NETWORK_FEE<br/>refund (maxFee − actualFee) to user
    OPEN --> RELEASED: ReleaseReservation(reason)<br/>IN_FLIGHT → USER_WALLET (full reversal)

    COMMITTED --> COMMITTED: duplicate Commit → idempotent replay
    RELEASED --> RELEASED: duplicate Release → idempotent replay

    COMMITTED --> [*]
    RELEASED --> [*]

    note right of OPEN
      principal + maxFee are fenced off together, so a
      gas spike between request and broadcast can never
      eat the principal or overdraw the wallet.
    end note
```

Every phase is a balanced transaction, so **value is conserved at every step**.
Illegal transitions (e.g. *release after commit*) return `ErrReservationClosed`
→ `FAILED_PRECONDITION`; repeating the *same* terminal transition is a benign
idempotent replay.

Worked example — withdraw $80 with up to $5 reserved gas, actual gas $3:

| Phase    | USER_WALLET | IN_FLIGHT | OMNIBUS_HOT | NETWORK_FEE |
| -------- | ----------: | --------: | ----------: | ----------: |
| Reserve  |       −8500 |    +8500  |           — |           — |
| Commit   |       +200  |    −8500  |       +8000 |        +300 |
| **Net**  |   **−8300** | **0**     |    **+8000**|    **+300** |

The user is out $83 (principal + actual gas); hot custody gained $80 to send
on-chain; we recognised $3 of gas expense. Each row sums to zero.

---

## Idempotency × at-least-once

Kafka delivers **at-least-once**, so every write is **idempotent on a key derived
from the triggering fact** (e.g. `chain:txHash:logIndex`, or a saga id).

- **`PostTransaction`** is idempotent on `idempotency_key` (UNIQUE index). A
  replay returns the *original* `transaction_id` with `idempotent_replay = true`
  — never a second posting.
- Same key with a **different payload** is not a replay — it's a bug or an
  attack. We detect it via a content **fingerprint** and return
  `ErrIdempotencyConflict` (`ALREADY_EXISTS`) rather than silently masking it.
- **`Reserve`** is idempotent on its key (returns the same `reservation_id`);
  **`Commit`/`Release`** are idempotent on the reservation's terminal state and
  use deterministic settlement keys (`<rsv>:commit` / `<rsv>:release`).

Concurrency is serialized at the store: PostgreSQL via the unique indexes and
`SELECT … FOR UPDATE` on reservations; `MemStore` via a single mutex. Both make
operations linearizable — see the `-race` concurrency tests.

---

## Layout

```
services/ledger-core/
  cmd/ledger-core/main.go      # runnable entrypoint (JSON transport; gRPC in prod)
  internal/money/              # big.Int minor-unit money type (+ tests)
  internal/ledger/             # domain core: invariants, reservations, Store
    service.go                 #   PostTransaction / Reserve / Commit / Release / GetBalance
    memstore.go                #   in-memory Store (tests + local run)
    postgres.go                #   database/sql Store (production)
    *_test.go                  #   double-entry, idempotency, reservation, concurrency
  internal/grpcserver/         # handlers + proto-mirroring DTOs + status mapping
deploy/postgres/init.sql       # immutable-ledger schema (constraints, triggers, outbox)
```

---

## Run & test

```bash
# Build + test (uses the in-memory store; no Postgres needed)
go build ./...
go test ./...
go test -race ./...      # prove the concurrency guarantees

# Run locally (JSON transport on :50051, in-memory store)
go run ./cmd/ledger-core
```

Try a deposit end-to-end:

```bash
# 1) provision a user wallet (out-of-band admin convenience)
ACC=$(curl -s localhost:50051/v1/accounts:provisionUser \
  -d '{"ownerId":"cust-1","asset":"USD","scale":2}' | sed 's/.*"accountId":"//;s/".*//')

# 2) credit $5.00 from a treasury suspense account (must net to zero)
curl -s localhost:50051/v1/transactions:post -d "{
  \"idempotencyKey\":\"deposit:0xabc:3\",
  \"reference\":\"deposit\",
  \"postings\":[
    {\"accountId\":\"sys:SUSPENSE:USD\",\"amount\":{\"asset\":\"USD\",\"units\":\"-500\",\"scale\":2}},
    {\"accountId\":\"$ACC\",\"amount\":{\"asset\":\"USD\",\"units\":\"500\",\"scale\":2}}
  ]}"

# 3) read the balance triad
curl -s localhost:50051/v1/balances:get -d "{\"accountId\":\"$ACC\"}"
# => {"available":{"asset":"USD","units":"500","scale":2}, "reserved":..., "pendingIncoming":...}
```

Configuration (env): `LEDGER_GRPC_ADDR` (listen address, default `:50051`),
`LEDGER_DB_DSN` (Postgres DSN; unset → in-memory store).

### Production build

In CI the gRPC/protobuf stubs are generated (`buf generate`) and the pgx driver
is registered via a build-tagged blank import, so `sql.Open("pgx", dsn)`
resolves and the gRPC server replaces the JSON shim. The domain core is unchanged.
