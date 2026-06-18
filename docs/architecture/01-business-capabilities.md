# 01 — Business Capabilities

> The capability map for Crypto Rails: *what* the platform must be able to do,
> independent of *how*. Each capability names the services that realize it and a
> maturity (MVP — built/contracted now, or Later — designed-for, not yet wired).
> This is the bridge from the neobank's business architecture to the microservices
> in [`04-microservices.md`](04-microservices.md).

## How to read this

A **business capability** is a stable noun — "Custody", "Withdrawals" — that
survives reorganisations of teams and rewrites of code. It answers *what the
business can do*. A capability is realised by one or more **services** (the *how*),
exercised through **business processes** ([`02-business-processes.md`](02-business-processes.md)),
and operates on **business objects** ([`03-business-objects.md`](03-business-objects.md)).

The guiding architecture (from [`00-overview.md`](00-overview.md)) splits the world
in two: a **synchronous, ACID ledger** that is the source of truth for *value*, and
an **asynchronous, probabilistic chain** that is the source of truth for *facts*.
Every crypto capability below exists to let those two realities cooperate without
either corrupting the other.

## Capability map

```mermaid
flowchart TB
  subgraph NEOBANK["Neobank (fiat) — pre-existing core"]
    KYC[Identity & KYC]
    FIATLED[Core Ledger<br/>fiat sub-ledger]
    FIATPAY[Fiat Payments<br/>SEPA / ACH / cards]
    CASE[Compliance & Case Mgmt]
    DL[(Data Lake<br/>analytics + reg reporting)]
  end

  subgraph CRYPTO["Crypto Rails — this repo"]
    CUST[Custody]
    DEP[Deposits]
    WD[Withdrawals]
    TRADE[Trading / Swap]
    STAKE[Staking]
    SETTLE[Settlement / Ledger]
    COMP[Compliance / Travel-Rule]
    RECON[Reconciliation]
    OBS[Observability]
  end

  KYC --> CUST
  KYC --> COMP
  FIATLED <--> SETTLE
  FIATPAY -. on/off-ramp .-> DEP
  FIATPAY -. on/off-ramp .-> WD
  CASE <--> COMP
  CASE <--> RECON

  CUST --> WD
  CUST --> DEP
  DEP --> SETTLE
  WD --> SETTLE
  TRADE --> SETTLE
  STAKE --> SETTLE
  SETTLE --> RECON
  SETTLE --> DL
  RECON --> DL
  COMP --> DL
  OBS -. instruments .-> CRYPTO
```

Crypto Rails is **not** a parallel bank — it is a sub-ledger and a set of
chain-facing capabilities that plug into the neobank's existing Identity, Core
Ledger and Compliance capabilities. The fiat core already knows how to hold a
liability to a customer and report it; Crypto Rails teaches it to hold that
liability in BTC and ETH, and to move it across public networks safely.

## Capabilities in depth

### Custody — *hold customer crypto safely*

The ability to control private keys on behalf of customers and the business, with
a tiered blast-radius model (hot / warm / cold) and policy enforcement at the
signing boundary. This is the load-bearing capability: everything else assumes we
can hold and move keys without a single compromise draining the float.

- **Realized by:** `signing-service` (keys, MPC/HSM, policy engine), `wallet`
  (address derivation, no keys), and the `OMNIBUS_HOT`/`OMNIBUS_COLD` accounts in
  `ledger-core`.
- **Maturity:** MVP. Tiering, policy engine, dual-control quorum, kill-switch and
  real secp256k1 signing are implemented; the MPC/HSM primitives are simulated to
  the documented boundary (see [`08-security-wallets.md`](08-security-wallets.md),
  ADR-`0002-custodial-vs-noncustodial.md`).

### Deposits — *receive inbound crypto and credit the customer*

Detect inbound transfers to per-user deposit addresses, attribute them to a
customer, and credit them — *pending* on first sight, *spendable* only after
per-asset finality. Reorg-safety is intrinsic, not bolted on.

- **Realized by:** `chain-indexer` (detection, confirmations, reorgs), `wallet`
  (`ResolveAddress`), `crypto-orchestrator` (deposit saga), `ledger-core`
  (`PostTransaction`). Topics: `chain.deposit.detected`, `chain.deposit.confirmed`,
  `chain.reorg.detected`.
- **Maturity:** MVP (EVM + UTXO).

### Withdrawals — *send customer crypto out, exactly once*

Move value from a customer's spendable balance onto a public chain via a
**two-phase reservation saga**: reserve before broadcast, commit on finality,
release on failure. Funds can never be double-spent while a tx is in flight.

- **Realized by:** `crypto-orchestrator` (the saga), `ledger-core`
  (`Reserve`/`Commit`/`Release`), `signing-service` (`Sign`/`RequestApproval`),
  `gas-oracle` (fee/UTXO selection), `node-gateway` (broadcast), `chain-indexer`
  (confirmation / dropped-replaced detection). Topics: `withdrawal.requested` →
  `signed` → `broadcast` → `confirmed`/`failed`.
- **Maturity:** MVP.

### Trading / Swap — *convert between assets*

Allow a customer to exchange one asset for another (crypto↔crypto, crypto↔fiat).
Pricing and execution are out of scope for this repo; what Crypto Rails owns is the
**settlement** of a fill into the ledger as a balanced multi-leg transaction and
the **custody** of any on-chain leg.

- **Realized by:** an external pricing/RFQ engine (Later) settling through
  `ledger-core` `PostTransaction` (debit asset A user wallet, credit asset B,
  credit `FEE_INCOME` for the spread). On-chain DEX execution would reuse the
  Withdrawals saga and `signing-service`.
- **Maturity:** Later (settlement contract exists; execution engine not in repo).

### Staking — *earn yield on held assets*

Delegate or lock customer assets with a validator/protocol to earn rewards,
tracking principal, accruing rewards, and unbonding periods as distinct ledger
states. Conservatively MVP-excluded because slashing and unbonding add liability
states the core flows don't yet model.

- **Realized by:** `signing-service` (sign stake/delegate/unbond txns through the
  custody tiers), `crypto-orchestrator` (a staking saga analogous to withdrawal),
  `ledger-core` (a `STAKED` / `UNBONDING` sub-state, modelled today as dedicated
  treasury accounts). See [`02-business-processes.md`](02-business-processes.md) §f.
- **Maturity:** Later.

### Settlement / Ledger — *the authoritative record of value*

Immutable, double-entry, ACID accounting. Every movement of value — deposit,
withdrawal, fee, swap, reorg reversal — is a balanced transaction that nets to zero
per asset. Balances are *derived* from the journal, never stored.

- **Realized by:** `ledger-core` (Go). Contract: `proto/ledger/v1/ledger.proto`.
  Emits `ledger.posting.recorded` (outbox CDC) to the lake.
- **Maturity:** MVP. This is the most mature capability in the system.

### Compliance / Travel-Rule — *meet the regulatory bar to move value*

Sanctions/allowlist screening of counterparties, Travel-Rule (FATF) originator/
beneficiary data exchange on transfers above threshold, and suspicious-activity
surfacing. In Crypto Rails the *enforcement hook* is the `signing-service` policy
engine (destination allowlist, caps) plus screening upstream of
`withdrawal.requested`.

- **Realized by:** `signing-service` (`destination_allowlist`, `require_allowlist`,
  velocity caps), the neobank's existing Compliance/Case-management capability,
  and the data lake for retrospective monitoring and reporting.
- **Maturity:** MVP for the enforcement primitives (allowlist + caps + audit log);
  Travel-Rule message exchange and screening integration are Later.

### Reconciliation — *prove the books match the chain*

Continuously and at end-of-day, prove that the ledger's view of custody equals the
chain's view: `Σ ledger balances == Σ on-chain balances` per asset, with every
discrepancy routed to `SUSPENSE` for investigation. This is the capability auditors
and the board actually care about.

- **Realized by:** a reconciliation job (Later, runs in the data platform) reading
  the `ledger.posting.recorded` CDC feed and on-chain balances via `node-gateway`,
  writing breaks to `SUSPENSE` via `ledger-core`. See
  [`06-data-lake.md`](06-data-lake.md) and [`02-business-processes.md`](02-business-processes.md) §e.
- **Maturity:** MVP design, Later implementation (the data feeds — outbox CDC, the
  `SUSPENSE` account — already exist).

### Observability — *know the system is healthy and correct*

Liveness, lag, and correctness telemetry: indexer head-lag per chain, Kafka
consumer-group lag, saga state distributions, signer policy-rejection rates,
node-gateway endpoint health, and reconciliation breaks. A custodian that cannot
*see* a stuck saga or a diverged node is operating blind.

- **Realized by:** `chain.block.observed` (lag metrics), `node-gateway` `/health`,
  per-service metrics/traces (the `traceId` in the envelope threads sync+async),
  and the DLQ (`platform.dlq`) as the failure of last resort.
- **Maturity:** MVP for the primitives (health endpoints, block-observed topic,
  trace propagation); dashboards/alerting are operational, not code.

## Maturity summary

| Capability | Primary services | Maturity |
|---|---|---|
| Custody | `signing-service`, `wallet` | **MVP** |
| Deposits | `chain-indexer`, `wallet`, `crypto-orchestrator`, `ledger-core` | **MVP** |
| Withdrawals | `crypto-orchestrator`, `ledger-core`, `signing-service`, `gas-oracle`, `node-gateway`, `chain-indexer` | **MVP** |
| Settlement / Ledger | `ledger-core` | **MVP** |
| Compliance / Travel-Rule | `signing-service`, neobank Compliance | MVP (enforcement) / Later (Travel-Rule) |
| Observability | all (`chain.block.observed`, `/health`, traces, DLQ) | MVP (primitives) |
| Reconciliation | recon job, `ledger-core`, `node-gateway` | MVP design / Later impl |
| Trading / Swap | external pricing + `ledger-core` + Withdrawals saga | Later |
| Staking | `signing-service`, `crypto-orchestrator`, `ledger-core` | Later |

## How crypto plugs into the neobank

The neobank already owns **Identity/KYC**, a **fiat Core Ledger**, **Fiat
Payments**, and **Compliance/Case-management**. Crypto Rails does not duplicate
them:

- **One customer, one identity.** `owner_id` on a crypto `USER_WALLET` account *is*
  the neobank customer id. KYC is done once, upstream.
- **One ledger discipline, two sub-ledgers.** `ledger-core` records USD cents, BTC
  satoshi and ETH wei as the *same* integer-minor-unit primitive, so the crypto
  sub-ledger consolidates with the fiat sub-ledger by construction (a swap is a
  single balanced transaction spanning both).
- **One compliance spine.** Crypto screening and Travel-Rule feed the *existing*
  case-management capability; we add chain-specific enforcement at the signer, not a
  second compliance org.
- **One on/off-ramp.** Fiat Payments funds crypto purchases and receives proceeds;
  the boundary is a balanced ledger transaction, not a reconciliation nightmare.

## Cross-links

- Processes that exercise these capabilities → [`02-business-processes.md`](02-business-processes.md)
- The domain objects they operate on → [`03-business-objects.md`](03-business-objects.md)
- The services that realize them → [`04-microservices.md`](04-microservices.md)
- Custody depth → [`08-security-wallets.md`](08-security-wallets.md)
- ADRs: `0002-custodial-vs-noncustodial.md`, `0004-self-hosted-vs-managed-rpc.md`, `0005-double-entry-ledger-postgres.md`
