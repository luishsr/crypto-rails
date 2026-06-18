# 03 — Business Objects (Domain Model & Ubiquitous Language)

> The shared glossary for the whole org. Every object here has one definition, used
> identically by Go, TypeScript, the events, and the data lake. Field names trace
> to `proto/*/v1/*.proto` and `packages/events/src/*`. When in doubt, this document
> and those contracts win.

The domain has a hard spine: a **ledger** half (synchronous, ACID, Go — the source
of truth for *value*) and a **chain** half (asynchronous, probabilistic, TypeScript
— the source of truth for *facts*). The objects below are grouped accordingly.

## Domain model (overview)

```mermaid
classDiagram
  class Account
  class Transaction
  class Posting
  class Reservation
  class Asset
  class Address
  class DepositIntent
  class WithdrawalSaga
  class SigningRequest
  class Approval
  class ChainEvent
  class Node

  Account "1" --> "*" Posting : legs reference
  Transaction "1" *-- "2..*" Posting : balanced set
  Account "1" --> "0..*" Reservation : fences balance
  Reservation "1" --> "1..2" Transaction : reserve/commit|release
  Asset "1" --> "*" Account : denominates
  Asset "1" --> "*" Address
  Address "*" --> "1" Account : credits (USER_WALLET)
  DepositIntent "1" --> "1" ChainEvent : detected/confirmed
  DepositIntent "1" --> "1" Transaction : pending then settled
  WithdrawalSaga "1" --> "1" Reservation
  WithdrawalSaga "1" --> "1" SigningRequest
  WithdrawalSaga "1" --> "*" ChainEvent : broadcast/confirmed/failed
  SigningRequest "1" --> "0..*" Approval : quorum
  ChainEvent "*" --> "1" Node : observed via
```

The ER view, focused on what is *persisted* (ledger in Postgres, saga/intent state
in Redis, address map in Postgres+Redis):

```mermaid
erDiagram
  ASSET ||--o{ ACCOUNT : denominates
  ACCOUNT ||--o{ POSTING : "is leg of"
  TRANSACTION ||--|{ POSTING : "balanced legs"
  ACCOUNT ||--o{ RESERVATION : fences
  RESERVATION ||--|| TRANSACTION : "reserve tx"
  ADDRESS }o--|| ACCOUNT : "credits user"
  DEPOSIT_INTENT ||--|| ADDRESS : "received at"
  WITHDRAWAL_SAGA ||--|| RESERVATION : holds
  WITHDRAWAL_SAGA ||--|| SIGNING_REQUEST : authorizes
  SIGNING_REQUEST ||--o{ APPROVAL : "quorum of"

  ASSET {
    string code PK "ETH/BTC/USDC/USD"
    uint scale "18/8/6/2"
  }
  ACCOUNT {
    string id PK "ULID"
    string acct_type "USER_WALLET/OMNIBUS/..."
    string owner_id
    string asset
  }
  TRANSACTION {
    string id PK "ULID"
    string idempotency_key UK
    string reference
  }
  POSTING {
    string account_id FK
    string asset
    string units "signed minor"
  }
  RESERVATION {
    string id PK
    string user_account_id FK
    string state "OPEN/COMMITTED/RELEASED"
  }
  ADDRESS {
    string address PK
    string chain
    string user_id
    string asset
    string kind
  }
  DEPOSIT_INTENT {
    string key PK "chain:txHash:vout"
    string state
  }
  WITHDRAWAL_SAGA {
    string withdrawal_id PK
    string user_id
    string status
  }
  SIGNING_REQUEST {
    string idempotency_key PK
    string tier
    string approval_id
  }
  APPROVAL {
    string approval_id PK
    string operator_id
  }
```

---

## Ledger objects (Go core — source of truth for value)

### Asset
The unit of value. `code` (ETH, BTC, USDC, USD) + `scale` (fractional digits the
minor unit represents: ETH 18, BTC 8, USDC 6, USD 2). **Money is never a float:**
it is an integer count of minor units carried as a *signed decimal string*
(`units`) because 1e18 wei overflows int64/float64. Defined as `Money{asset, units,
scale}` in `proto/ledger/v1` and mirrored in `events/schemas.ts` (`units` regex
`^-?\d+$`). **Invariant:** arithmetic only between equal `(asset, scale)`.

### Account
A balance bucket. **Fields:** `id` (ULID), `type` (`AccountType`), `owner_id`
(customer id, or `TREASURY` for system accounts), `asset`, `created_at`.

| `AccountType` | Meaning | Whose money |
|---|---|---|
| `USER_WALLET` | a customer's spendable balance | **our liability** to the customer |
| `OMNIBUS_HOT` | pooled on-chain hot custody | asset we control |
| `OMNIBUS_COLD` | pooled cold custody | asset we control |
| `FEE_INCOME` | revenue from spreads / fee markup | income |
| `NETWORK_FEE` | gas / miner fees paid | expense |
| `IN_FLIGHT` | value committed to chain, not yet final | transient |
| `SUSPENSE` | unreconciled / manual-review bucket | quarantine |

**Invariants.** Balances are **never stored** — always derived by summing immutable
postings. User wallets are provisioned out-of-band; treasury/system accounts are
auto-provisioned per asset with deterministic ids (`sys:HOT:ETH`, `sys:SUSPENSE:USD`).
**Lifecycle:** created → (only ever accrues postings) → never deleted.

### Transaction
An atomic, balanced set of postings — the only unit of value movement. **Fields:**
`id` (ULID), `idempotency_key` (UNIQUE — typically the saga/intent id), `reference`
(human-readable, e.g. `deposit:0xabc:logIndex=3`), `postings[]`, `metadata` (chain,
tx_hash, confirmations — immutable audit). **Invariants:** (1) the sum of all legs
**nets to zero per asset**, enforced twice — in Go before persistence and in
Postgres as a `DEFERRABLE INITIALLY DEFERRED` constraint trigger at `COMMIT`; (2)
append-only — `UPDATE`/`DELETE` blocked by trigger; a mistake is fixed by a
**compensating transaction**, never an edit; (3) idempotent on `idempotency_key` —
replay returns the original `transaction_id` with `idempotent_replay=true`; the same
key with a *different* payload is `ErrIdempotencyConflict` (`ALREADY_EXISTS`), not a
silent mask. **Lifecycle:** posted → (immutable forever).

### Posting
One leg of a transaction. **Fields:** `account_id`, `amount` (signed `Money`).
**Sign convention (ADR-`0005`): credits positive, debits negative.** **Invariant:**
exists only inside a balanced transaction; never standalone.

### Reservation
The two-phase fence that makes withdrawals safe. `Reserve` debits `USER_WALLET` and
credits `IN_FLIGHT`, fencing **principal + maxNetworkFee together**. **Fields:** `id`,
`user_account_id`, `amount`, `max_network_fee`, derived `state`.

```mermaid
stateDiagram-v2
  [*] --> OPEN : Reserve(principal + maxNetworkFee)
  OPEN --> COMMITTED : CommitReservation(actualFee, txHash)
  OPEN --> RELEASED : ReleaseReservation(reason)
  COMMITTED --> COMMITTED : duplicate Commit → idempotent replay
  RELEASED --> RELEASED : duplicate Release → idempotent replay
  COMMITTED --> [*]
  RELEASED --> [*]
```

**Invariants:** every phase is a *balanced* transaction (value conserved at every
step); on commit, `IN_FLIGHT → OMNIBUS_HOT + NETWORK_FEE` and `(maxFee − actualFee)`
is refunded to the user; on release, `IN_FLIGHT → USER_WALLET` (full reversal);
illegal transitions (release after commit) → `ErrReservationClosed`
(`FAILED_PRECONDITION`); repeating the same terminal transition is a benign replay.
Concurrency is serialized with `SELECT … FOR UPDATE`. **The balance triad** every
account exposes: `available` (settled, spendable) / `reserved` (in-flight
withdrawals) / `pending_incoming` (deposits seen but not final) — see
`GetBalanceResponse`.

---

## Chain & custody objects (TypeScript async world — source of truth for facts)

### Address (Wallet/Address)
A chain address the platform controls or attributes. **Fields:** `address`, `chain`,
`derivation_path` (e.g. `m/44'/60'/0'/0/idx`), `kind` (`DEPOSIT` per-user receive /
`HOT` omnibus / `COLD` omnibus), and for deposit addresses the resolved
`{user_id, asset}`. **Owned by `wallet`**, which holds **no private keys** —
receive-address derivation is public-key only (xpub); signing lives in
`signing-service`. **Invariants:** `DeriveDepositAddress` is deterministic per
`(user_id, chain, asset)`; `ResolveAddress` is the reverse lookup the indexer hits
at high RPS (Redis-backed); `user_id=""` means *not ours, ignore*. **Lifecycle:**
derived → mapped (`address→user`) → (deposits forwarded/swept to omnibus hot).

### DepositIntent
The tracked lifecycle of one inbound transfer. **Identity / idempotency key:**
`(chain, txHash, vout|logIndex)` — a replay of the same on-chain fact carries the
same key. **States:** `detected` (1 conf, `pending_incoming` credited) → `confirmed`
(≥ per-asset finality, swept to `available`) → terminal; or `dropped` if its block
is orphaned before confirmation. Carries `userId, address, amount, confirmations,
requiredConfirmations` (see `DepositDetected`/`DepositConfirmed` schemas).

### WithdrawalIntent / WithdrawalSaga
The persisted state machine for an outbound transfer. **Identity:** `withdrawalId`
(partition key `userId`). **Fields:** `userId, chain, asset, toAddress, amount,
maxNetworkFee`, plus saga `status` (Redis) and references to its `Reservation` and
`SigningRequest`. **States:** `requested → reserved → {awaiting_approval} → signed →
broadcast → confirmed | released` (see [`02-business-processes.md`](02-business-processes.md) §b).
**Invariants:** durable status + pure next-step plan = restart-safe; deterministic
idempotency keys per command; terminal-status guards make redelivery a no-op.
**Failure reasons** (`WithdrawalFailed`): `dropped | replaced | reverted |
policy_rejected | insufficient_funds`.

### SigningRequest
A request for a signature over custodied value — *intent*, not authority. **Fields
(`SignRequest`):** `idempotency_key` (saga id), `tier` (HOT/WARM/COLD), `family`
(EVM/UTXO), `chain`, `from_address`, `to_address`, `amount_minor`, `asset`,
`max_fee_minor`, `sighashes[]` (one per UTXO input; EVM sends exactly one),
`unsigned_tx` (audit), `context` (user_id, geo, device, risk_score for policy).
**Invariants:** the signer recomputes the required tier and refuses a downgrade
(`TIER_DOWNGRADE`); idempotent on `idempotency_key` (replay returns the cached
signature, never a second one); a different payload under the same key is
`REPLAY_PAYLOAD_MISMATCH`. **Lifecycle:** HOT → synchronous `Signature[]`; WARM/COLD
→ `FAILED_PRECONDITION` + `approval_id`, completes after quorum.

### Approval
A single operator's sign-off on a WARM/COLD request, accumulated to quorum.
**Fields:** `approval_id`, `operator_id`. **Invariants:** **dual-control** — quorum
requires *distinct, authorised* operators (WARM ≥ 2, COLD ≥ 3); one person can never
reach quorum; every queue/sign-off/grant/rejection is appended to an immutable audit
log. On the call that completes quorum the signer emits `signing.approval.granted
{approvalId, withdrawalId, tier, approvers[]}` and caches the completed signature.

### Policy
The data-not-code rules the signer enforces (`Policy` message). **Fields:** `asset`,
`tier`, `max_per_tx_minor`, `max_daily_minor`, `required_approvals`,
`destination_allowlist[]`, `require_allowlist`. **Invariant:** the active policy set
is an immutable, signed artifact tunable without redeploying the signer (ADR-`0011`).

### ChainEvent
The umbrella for observed on-chain facts the indexer emits. Common `chainRef`:
`chain, txHash, blockNumber, blockHash, logIndex?` (EVM token transfers) / `vout?`
(UTXO outputs). Concrete events: `DepositDetected`, `DepositConfirmed`,
`ReorgDetected{depth, newTipHash, newTipNumber, orphanedTxHashes[]}`, and the
withdrawal-saga facts (`broadcast/confirmed/failed`). **Invariant:** all are
**past-tense facts**, never commands; partition-keyed by the entity whose ordering
matters (`userId` for deposits/withdrawals, `chain` for block/reorg).

### Node / Provider
An RPC upstream behind `node-gateway`. **Fields:** `tier` (0 self-hosted / 1 managed:
Infura/Alchemy/QuickNode), `chain`, health (`breaker` closed/open/half-open,
`quarantined`, `head` height, `latencyMs`, `errorRate`, `usable`). **Invariant:** an
endpoint is *usable* only if its breaker permits AND it is not consistency-quarantined
AND it has rate-limit budget; self-hosted preferred until genuinely unusable. See
[`07-node-infrastructure.md`](07-node-infrastructure.md).

## Object → owner → store

| Object | Owning service | System of record |
|---|---|---|
| Asset, Account, Transaction, Posting, Reservation | `ledger-core` | PostgreSQL (immutable) |
| Address (derivation + map) | `wallet` | Postgres + Redis cache |
| DepositIntent (pending set) | `chain-indexer` / `crypto-orchestrator` | Redis + Kafka facts |
| WithdrawalSaga | `crypto-orchestrator` | Redis (`sagaStore`) + Kafka facts |
| SigningRequest, Approval, Policy | `signing-service` | Redis (idempotency/velocity) + audit log |
| ChainEvent | `chain-indexer` | Kafka (source of truth = chain) |
| Node/Provider health | `node-gateway` | in-memory runtime + `/health` |

## Cross-links

- Lifecycles in action → [`02-business-processes.md`](02-business-processes.md)
- Which service owns which object → [`04-microservices.md`](04-microservices.md)
- Event payload schemas → [`05-event-processing.md`](05-event-processing.md)
- ADRs: `0005-double-entry-ledger-postgres.md`, `0011-signing-policy-and-failsafes.md`
