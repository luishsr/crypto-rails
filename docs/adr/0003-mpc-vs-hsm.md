# ADR-0003: Key management — tiered MPC (hot/warm) + HSM (cold)

- Status: Accepted
- Date: 2026-06
- Deciders: Crypto Architecture, Security
- Tags: custody, mpc, hsm, key-management, security

## Context

We are a custodian (ADR-0002), so private keys controlling the omnibus wallets are the
crown jewels: anyone who can produce a signature can move customer funds. The JD
requires *"hot/warm/cold wallet structures"* and *"experience implementing
Multi-Party Computation (MPC) … or integrating HSM."*

The key-management problem has two axes that pull in opposite directions:

- **Throughput / automation.** Routine user withdrawals happen continuously and must be
  signed in milliseconds by software, with no human in the loop. That needs an *online,
  automatable* signer.
- **Blast radius / assurance.** The bulk of assets must be protected such that no
  software compromise — and ideally no single human — can move them. That needs an
  *offline, hardware-rooted, human-gated* signer.

No single key-storage technology optimizes both. A plain hot key is fast but a single
point of catastrophic compromise. An air-gapped HSM is bulletproof but cannot service
thousands of automated payouts. The signing tiers already exist in the contract
(`KeyTier { HOT, WARM, COLD }` in `proto/signing/v1`), so the decision is *which custody
technology backs each tier*.

## Decision

**A tiered hybrid: threshold-ECDSA MPC for the HOT and WARM tiers, an air-gapped
PKCS#11 HSM for the COLD tier.** The custody technology is matched to the blast radius
of the key, and the tier is **chosen from the amount/asset and independently re-checked
by the signer** so a caller can never route a large transfer through a lower-blast-radius
key (the "tier downgrade" refusal — ADR-0011).

| Tier | Backend | Key existence | Automation | Approvals | Holds |
|---|---|---|---|---|---|
| **HOT** | `MpcSigner` threshold-ECDSA, Shamir t-of-n | never assembled; signing needs quorum `t` of `n` shares | automatic within caps | 0 | small float (minutes–hours of outflow) |
| **WARM** | `MpcSigner` higher t-of-n | as above, tighter quorum | quorum-gated | ≥ 2 distinct operators | larger withdrawals |
| **COLD** | `HsmSigner` PKCS#11, air-gapped | single non-extractable token object (`CKA_SENSITIVE`, `CKA_EXTRACTABLE=false`) | manual ceremony | ≥ 3 distinct operators | treasury / omnibus bulk |

Both backends emit **real secp256k1 signatures** (EIP-2 low-`s`). Funds flow *up* the
tiers for safety (sweep → hot → cold) and *down* for liquidity (cold ceremony tops up
hot). See [`08-security-wallets.md`](../architecture/08-security-wallets.md).

> **Why MPC for hot/warm specifically.** Threshold ECDSA removes the *single point of
> compromise*: the private key is **never reconstructed** in normal operation — `n`
> shares run an interactive protocol that emits `(r,s)` while each share stays put.
> Stealing the key requires `t` of `n` shares *simultaneously*, which can be spread
> across hosts, accounts, and trust domains. And — unlike an HSM — it stays **online
> and automatable**, so it can service the hot path at speed.

## Alternatives considered

### A. Plain hot key(s) — a private key in app memory / KMS for everything
- **Pros:** simplest; fastest signing; trivial to operate; one code path.
- **Cons (rejected):** a *single point of catastrophic compromise*. A memory disclosure,
  a dependency supply-chain attack, an SSRF that reaches KMS, or one bad insider drains
  every wallet the key controls. Acceptable only for a *tiny* hot float with hard caps,
  never for the bulk. Using it everywhere is how exchanges get drained. We bound this
  risk by making even the hot tier MPC (no single host holds the key) **and** keeping
  only a small float there.

### B. HSM for everything (PKCS#11 hardware for all tiers)
- **Pros:** hardware root of trust; non-extractable keys; FIPS-140 assurance;
  regulator-friendly.
- **Cons (rejected as the *whole* answer):** an HSM is a single physical/logical device
  — without an MPC layer it is still a single point of control (whoever can call
  `C_Sign` can sign), and *air-gapped* HSMs cannot service automated hot-path throughput
  at all. A networked HSM that *can* keep up reintroduces an online single point of
  control and a per-operation cost/latency that throttles the hot path. HSM is *ideal*
  for the rarely-moved cold bulk and *wrong* for high-frequency automated payouts —
  hence cold-only.

### C. On-chain multisig (e.g. Gnosis Safe / m-of-n on-chain) for everything
- **Pros:** transparent, auditable approvals enforced on-chain; battle-tested on EVM;
  no off-chain key-share protocol to run.
- **Cons (rejected):** **chain-specific and not universal** — there is no equivalent
  primitive on UTXO chains (Bitcoin multisig exists but is a different, clumsier model),
  so a multi-chain custodian can't standardize on it. Every signer change or policy
  change is an on-chain transaction (gas + latency + a deploy). It leaks the custody
  structure publicly. And it still doesn't protect the *individual* signer keys — each
  multisig participant key needs its own storage answer, recreating this very problem.
  Off-chain MPC gives multi-party security that is **chain-agnostic** (it's just ECDSA),
  private, and instantly reconfigurable as data.

### D. Single MPC cluster for *all* tiers (MPC, no HSM cold tier)
- **Pros:** one technology; uniform tooling; strong distributed-trust everywhere;
  online and fast.
- **Cons (rejected):** MPC shares are still *software* on networked hosts. For the
  bulk reserve we want a **physical air-gap and a hardware root of trust** — a class of
  protection (no network path exists at all) that pure online MPC cannot offer. Defense
  in depth wants the cold tier to fail differently (physical possession + device auth)
  from the hot tier (`t`-of-`n` share theft), so a single technique's flaw can't take
  everything. Hence MPC hot/warm **and** HSM cold.

## Consequences

### Positive
- **Blast radius is the design variable.** A hot-key compromise is bounded by the small
  float plus per-tx/daily caps; the bulk in cold is unreachable by software alone.
- **No single point of compromise on the hot path**: MPC means the key is never
  assembled; an attacker needs `t` shares at once.
- **Throughput where it's needed**: hot signing stays online and automatable (HOT `Sign`
  p99 < 250 ms, scaled horizontally — see [`04-microservices.md`](../architecture/04-microservices.md)).
- **Hardware assurance where it matters**: cold reserves carry a FIPS-grade,
  air-gapped, ceremony-gated root of trust; *"who authorised this key, and when"* is
  always answerable.
- Chain-agnostic: both backends produce standard secp256k1 signatures, so EVM and UTXO
  are served by the same custody model.

### Negative
- **Operational complexity**: two custody technologies, an MPC quorum to run, an HSM
  ceremony to script and witness, geographically split share custody, key rotation and
  disaster recovery for both.
- **MPC latency floor**: hot throughput is bounded by MPC protocol round-trips, not CPU
  — it does not scale by simply adding CPU.
- **Cold is deliberately slow**: a treasury move needs a human ceremony; liquidity
  planning (hot float sizing) must anticipate that.

### Mitigations
- Tier is recomputed and **downgrade is refused** by the signer (ADR-0011), so the speed
  of the hot tier never undermines the safety of the cold tier.
- Cold key ceremonies are scripted, witnessed, dual-controlled, with signed minutes and
  geographically split Shamir share custody (see [`08-security-wallets.md`](../architecture/08-security-wallets.md)).
- Hot-float sizing keeps cold ceremonies infrequent; an append-only audit log records
  every signing decision.
- **Honest simulation boundary**: in this repo `MpcSigner` Lagrange-reconstructs the
  scalar in-process (the share/threshold math is genuine; the in-process reconstruction
  is the illustrative shortcut a real GG20/CMP/DKLs cluster never takes) and `HsmSigner`
  simulates a PKCS#11 token — both emit real, verifiable signatures, with the production
  boundary documented in [`08-security-wallets.md`](../architecture/08-security-wallets.md).

## Related
- [ADR-0002](0002-custodial-vs-noncustodial.md) — why we hold keys at all (custodial model).
- [ADR-0011](0011-signing-policy-and-failsafes.md) — the policy/fail-safes and tier-downgrade refusal layered on these keys.
- Architecture: [`08-security-wallets.md`](../architecture/08-security-wallets.md), [`04-microservices.md`](../architecture/04-microservices.md).
</content>
