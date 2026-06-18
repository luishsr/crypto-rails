# ADR-0002: Custody model — custodial omnibus for the MVP, non-custodial optional later

- Status: Accepted
- Date: 2026-06
- Deciders: Crypto Architecture, Core Banking, Security, Compliance
- Tags: custody, regulation, security, ledger, product

## Context

The single most consequential crypto decision is *who holds the keys*. It determines
the regulatory posture, the security architecture, the UX, and the shape of the ledger.
The JD frames it directly: *"solve complex problems regarding non-custodial vs.
custodial setups."*

Forces:

- **Regulatory.** We are a licensed money platform (UAE/EU) pursuing approvals. A
  custodian holding customer assets is a known, licensable model with established
  AML/KYC, travel-rule, proof-of-reserves and audit expectations. It also makes us
  liable for those assets.
- **UX.** Most users want a *bank-like* experience: forget a password and recover the
  account; never lose funds to a lost seed phrase; instant internal transfers; fiat↔
  crypto in one balance. Self-custody UX (seed phrases, gas for every action,
  irreversible mistakes) is a non-starter for the mass-market product.
- **Security & blast radius.** Holding keys for many users concentrates risk into our
  custody system (mitigated by ADR-0003 MPC/HSM tiers and ADR-0011 policy). Holding no
  keys moves risk to the user.
- **Product feature set.** Internal transfers, trading, staking, spread/fee capture,
  and instant settlement are trivial when balances are an internal ledger entry and
  near-impossible (or on-chain-costly) when every movement is a user-signed on-chain tx.
- **Engineering cost.** A custodial omnibus model with an internal ledger is the bulk
  of what this repo already is. Per-user on-chain accounts multiply on-chain operations,
  gas, and key-management surface.

## Decision

**Custodial, omnibus, internal-ledger custody for the MVP**, designed so a
**non-custodial mode can be added later as an additive capability, not a rewrite.**

- **Omnibus pooling.** Customer assets are pooled into platform-controlled on-chain
  wallets — `ACCOUNT_TYPE_OMNIBUS_HOT` and `ACCOUNT_TYPE_OMNIBUS_COLD` in the ledger
  proto — not one on-chain wallet per user. A user's balance is a **liability** we owe
  them, recorded as `ACCOUNT_TYPE_USER_WALLET` in the double-entry ledger (ADR-0005).
  The chain holds the pooled asset; the ledger holds who owns what.
- **Per-user deposit *addresses*, pooled *custody*.** Each user gets a unique deposit
  address for clean attribution — an EVM CREATE2 **forwarder** (`DepositForwarder.sol`,
  derived off-chain by `wallet` from `H(userId,index)`) or a UTXO **HD leaf**
  (`m/44'/60'/0'/0/idx`, xpub-only) — and incoming funds are **swept** into the omnibus
  hot wallet. `wallet` holds **no private keys**; receive-address derivation is
  public-key only. (See [`08-security-wallets.md`](../architecture/08-security-wallets.md).)
- **Tiered custody for the pool.** Hot (small float, automated), warm (quorum), cold
  (air-gapped bulk) — keys managed per ADR-0003, policy per ADR-0011.
- **Non-custodial as a later, additive option.** A future "self-custody / Account
  Abstraction" mode (user-held or MPC-co-signed keys, the user as a counterparty rather
  than a liability) plugs in behind the same `signing-service` and ledger seams without
  re-architecting the core. We design the seams now; we don't build it now.

## Alternatives considered

### A. Fully non-custodial — keys held by the user, per-user on-chain accounts
The platform never controls funds; every movement is user-signed (EOA or smart wallet).

- **Pros:** "not your keys, not your coins" eliminated — we hold nothing, so we can't
  lose customer funds to a custody breach; lighter regulatory weight in some
  jurisdictions; aligns with crypto-native ideals.
- **Cons (rejected for MVP):**
  - **UX collapse for a bank.** No account recovery, seed-phrase loss = permanent fund
    loss, gas required for every action, irreversible fat-finger sends. Incompatible
    with a mass-market "modern money" product.
  - **Feature loss.** Instant internal transfers, unified fiat+crypto balance, trading
    against an internal book, and fee/spread capture all require either custody or
    awkward on-chain choreography.
  - **Cost.** Per-user accounts mean per-user on-chain operations and gas; deposit
    attribution and withdrawal become N independent on-chain problems.
  - It is a *different product*, not a cheaper version of this one. We keep the door
    open (see Decision), but it is not the MVP.

### B. Custodial but per-user on-chain wallets (one funded wallet per user)
Custodial keys, but each user has their own on-chain balance rather than a pool.

- **Pros:** on-chain balance maps 1:1 to a user; conceptually simple attribution;
  smaller blast radius per wallet.
- **Cons (rejected):** the platform still holds N sets of keys (full custodial risk)
  **without** the omnibus benefit. Sweeping, consolidation, gas top-ups, and key
  management explode with the user count. Withdrawals can't be batched across users
  (ADR-0009). You pay the custodial regulatory price *and* the per-user on-chain price.
  Pooling is strictly more efficient for the same custodial liability — hence omnibus.

### C. Third-party custodian (Fireblocks / BitGo / Copper) — outsource custody entirely
- **Pros:** fastest path to "secure custody"; insurance; offloads key management and
  some compliance; battle-tested MPC/HSM.
- **Cons (rejected as the *architecture*, retained as an *option*):** the orchestration
  layer — the actual product and the hard, differentiating engineering (bridging async
  chains to a sync ledger, indexing, reorg handling, policy) — still has to be built;
  outsourcing custody doesn't remove it. It also means vendor lock-in, per-tx fees at
  scale, and ceding control of the signing-policy fail-safes that are core to the
  security story (ADR-0011). The `signing-service` is deliberately a clean boundary, so
  a managed custodian can be slotted *behind* it later without changing callers — we
  buy optionality without surrendering the architecture.

### D. Smart-contract / Account-Abstraction custody (ERC-4337, on-chain policy)
Encode caps and approvals in on-chain smart-contract wallets.

- **Pros:** transparent, programmable policy; non-custodial-ish with social recovery;
  reduces off-chain trust.
- **Cons (rejected for MVP):** policy changes cost gas and a deploy; cross-chain
  coverage is uneven (no AA on UTXO chains at all); on-chain logic is a far larger
  attack surface than a reviewed off-chain policy engine; and it doesn't solve the
  fiat-side ledger at all. A strong candidate for the *non-custodial later* mode (Decision),
  not the unifying custody model for a multi-chain fiat+crypto platform today.

## Consequences

### Positive
- A **unified balance**: fiat cents, satoshi, and wei are all integer minor units in
  one double-entry ledger (ADR-0005); internal transfers and trading are ledger entries,
  instant and free of gas.
- **Capital efficiency**: one pooled hot float (minutes-to-hours of outflow) instead of
  N per-user balances; the bulk sits in cold (ADR-0003). Withdrawals batch across users
  (ADR-0009).
- A **licensable, auditable** posture: omnibus custody with an immutable ledger supports
  proof-of-reserves and reconciliation (on-chain pooled balance vs. ledger liabilities).
- Clean security seams: `wallet` holds no keys; `signing-service` is the sole custody
  boundary; a third-party custodian or a non-custodial mode can be added behind those
  seams without a rewrite.

### Negative
- **We are liable** for customer assets and a high-value target — custodial risk is
  concentrated into our key management.
- **Heavier regulation**: custody licensing, AML/travel-rule, proof-of-reserves,
  segregation-of-funds obligations.
- **Reconciliation burden**: the omnibus on-chain balance must continuously tie out to
  the sum of `USER_WALLET` liabilities; any drift is an incident.

### Mitigations
- Concentrated key risk is bounded by **tiered custody** (ADR-0003: MPC hot/warm, HSM
  cold) and a **data-driven policy engine with fail-safes** (ADR-0011: caps, velocity,
  allowlist, dual-control, kill-switch).
- The ledger is **immutable and double-entry**, with the `ACCOUNT_TYPE_SUSPENSE` bucket
  for unreconciled items, enabling continuous proof-of-reserves reconciliation.
- The custody boundary (`signing-service`) is isolated and swappable, preserving the
  option to adopt a third-party custodian or ship non-custodial mode later.

## Related
- [ADR-0003](0003-mpc-vs-hsm.md) — how the omnibus keys are actually managed (MPC/HSM tiers).
- [ADR-0005](0005-double-entry-ledger-postgres.md) — the internal ledger that records user liabilities.
- [ADR-0009](0009-transaction-batching-and-throughput.md) — batching, enabled by pooled custody.
- [ADR-0011](0011-signing-policy-and-failsafes.md) — the policy/fail-safes bounding custodial risk.
- Architecture: [`08-security-wallets.md`](../architecture/08-security-wallets.md), [`01-business-capabilities.md`](../architecture/01-business-capabilities.md).
</content>
