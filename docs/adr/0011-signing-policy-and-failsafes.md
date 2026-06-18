# ADR-0011: Signing policy as data, with layered fail-safes and separation of duties

- Status: Accepted
- Date: 2026-06
- Deciders: Security, Crypto Architecture, Core Banking, Compliance
- Tags: security, signing, policy, separation-of-duties, fail-safes

## Context

The `signing-service` is the custody boundary — *the only component permitted to produce a
signature over custodied value* (overview convention #5). Holding keys safely (ADR-0003) is
necessary but not sufficient: most real losses come not from key *theft* but from a key
being **used wrongly** — a compromised or buggy orchestrator requesting an illegitimate
withdrawal, an operator fat-fingering "18 extra zeros," a fee tampered upward during a gas
spike, a retried saga extracting a *second* signature at a new nonce (an on-chain
double-spend), or an insider pushing one large transfer through.

The JD requires *"fail-safes for signing services to prevent unauthorized withdrawals or
'fat finger' errors"* and *"hot/warm/cold wallet structures."* The forces:

- **Authorization ≠ authentication.** Even an authenticated caller must be *checked against
  policy* for every signature.
- **Policy must change without redeploying the signer.** Risk teams retune limits faster
  than we ship code; but policy changes are themselves security-sensitive.
- **Fail closed.** The safe failure for a signer is *not signing*.
- **No single point of compromise can move funds** — separation of duties.

## Decision

The signer **owns the keys *and* a data-driven policy engine**, enforces a fixed,
ordered chain of fail-safes, and is **isolated from orchestration**. Callers express
*intent*; the signer enforces *policy*. (See `proto/signing/v1/signing.proto` and
[`08-security-wallets.md`](../architecture/08-security-wallets.md).)

- **Policy is data, not code** (proto `Policy`): `max_per_tx_minor`, `max_daily_minor`,
  `required_approvals`, `destination_allowlist`/`require_allowlist`, per asset+tier. The
  active policy set is itself an **immutable, signed artifact**, so it can be tuned without
  redeploying the signer *and* every change is attributable.
- **Ordered fail-safe chain** (order is a security property — cheap/global guards before
  policy math before signing):
  1. **Kill-switch** (Redis flag, survives restart — ADR-0010) → `ABORTED` halts *all*
     signing during an incident.
  2. **Idempotency / anti-replay** → a replay returns the *cached* signature; same
     key/*different* payload → `ALREADY_EXISTS` (`REPLAY_PAYLOAD_MISMATCH`); a sighash is
     bound to exactly one key (`REPLAY_SIGHASH_REUSE`). This is what makes a retried saga
     *not* mint a second signature at a new nonce.
  3. **Tier-downgrade refusal** → the signer **recomputes** the required tier from
     amount/asset and refuses `requested < required` — a caller cannot route a large
     transfer through the low-blast-radius hot key.
  4. **Pure policy engine**: gas-spike ceiling → per-tx cap → **atomic** daily velocity
     (WATCH/MULTI, no TOCTOU) → destination allowlist → **fat-finger** guard (absolute
     bound + robust median-outlier).
  5. **Dual-control**: WARM/COLD (or anything needing `required_approvals ≥ 2`) returns
     `FAILED_PRECONDITION` + an `approval_id`; a **quorum of distinct authorised
     operators** must each sign off (one person can never reach quorum) before the
     signature completes and `signing.approval.granted` is emitted.
- **Separation of duties.** The orchestrator *builds* intent but holds **no keys**;
  `wallet` derives addresses but holds **no keys**; the signer holds keys but acts only
  within caps + quorum; operators approve but **cannot build** transactions; the ledger
  records value but **cannot sign**. No single role can both *originate* and *authorise* a
  movement.
- **Isolation.** The signer runs on its **own network segment, deploy cadence, and
  on-call** — a compromise of the orchestration layer cannot directly mint a withdrawal.
- **Fails closed**: any control that can't be satisfied means *don't sign*.

## Alternatives considered

### A. Policy enforced in the orchestrator (or the calling Banking API), signer just signs
- **Pros:** simpler signer; policy lives next to business logic; one less hop.
- **Cons (strongly rejected):** it **collapses separation of duties** — the component that
  *builds* the transaction would also *authorise* it, so a single compromise (or bug)
  mints withdrawals. The whole security model (overview #5) is that compromise of
  orchestration ≠ ability to withdraw. Policy *must* live behind the key, in the isolated
  signer, recomputed independently of whatever the caller claims.

### B. Policy as code / hard-coded constants in the signer
- **Pros:** no external policy store to secure; limits are reviewed like any code; can't be
  tampered at runtime.
- **Cons (rejected):** every limit change is a **redeploy** of the most sensitive service —
  too slow for risk response (a live incident may need caps tightened in minutes), and it
  couples policy cadence to release cadence. Policy-as-**data** gets the runtime agility;
  we recover the "can't-be-tampered" property by making the policy set an **immutable,
  signed artifact** (so it's data the risk team controls, but every version is attributable
  and integrity-checked). Best of both.

### C. On-chain policy (smart-contract enforced caps / allowlists / multisig)
- **Pros:** transparent, tamper-evident, enforced by the chain itself.
- **Cons (rejected as the engine):** chain-specific (no equivalent on UTXO — ADR-0003),
  every policy change costs gas + a deploy, latency/cost on the hot path, and a far larger
  attack surface than a reviewed off-chain engine. We *do* keep a thin on-chain backstop
  (`BatchDisburser` `onlyHotWallet` + per-call fat-finger cap — ADR-0009) as **defense in
  depth**, but the rich, fast, multi-chain policy engine is off-chain.

### D. A single big approval gate (human-approve everything, or approve nothing)
- **Pros:** trivial; either fully automated (fast) or fully manual (safe).
- **Cons (rejected):** "approve everything" can't service routine throughput; "approve
  nothing automatically" makes routine withdrawals unbearably slow. The **tiered** model
  (HOT automated within caps, WARM quorum, COLD ceremony — ADR-0003) puts the human cost
  exactly where the blast radius justifies it: small/routine flows are automated under
  hard caps, large/treasury flows demand humans.

### E. Order the checks arbitrarily (treat fail-safes as an unordered set)
- **Pros:** simpler to reason about as "a bag of checks."
- **Cons (rejected):** **order is a security property.** The kill-switch and idempotency
  must run *before* any policy math or signing — otherwise an incident-mode signer might
  still do expensive work or a replay might slip a second signature before a cap rejects
  it. Cheap/global/safety-critical guards first, then policy, then signing; the fixed order
  is part of the guarantee.

## Consequences

### Positive
- **Compromise of orchestration ≠ ability to withdraw** — the defining custodial security
  property holds; the signer independently re-checks everything.
- **Defense in depth against the real loss vectors**: unauthorized withdrawal (policy +
  isolation), fat-finger (bound + outlier guard + on-chain cap), gas-spike (ceiling),
  double-spend-by-replay (idempotency + nonce/sighash binding), insider (dual-control),
  active incident (kill-switch).
- **Fast risk response**: caps/allowlists retune as signed data with no redeploy.
- **Auditability**: an append-only log answers *"who authorised this, and why"* for every
  signature and approval (365 d `signing.approval.granted` retention).
- **Throughput where safe**: HOT path automated (p99 < 250 ms), humans only where blast
  radius warrants.

### Negative
- **Operational complexity**: a policy artifact to sign/distribute/version, a quorum to
  staff, a kill-switch runbook, atomic velocity state to operate.
- **Latency for WARM/COLD**: human-in-the-loop is deliberately slow (the saga parks at
  `awaiting_approval`).
- **A fail-closed signer can *stall* withdrawals** if a guard misfires — availability vs.
  safety, with safety winning.

### Mitigations
- A signer outage **stalls but never risks** funds: sagas park, reservations hold (ADR-0005);
  the signer targets 99.95% and is the safe component to fail.
- The policy artifact is **immutable and signed**; changes are reviewed and attributable;
  velocity is atomic (no TOCTOU); the kill-switch persists across restart (ADR-0010).
- Dual-control requires **distinct** operators (one person can't reach quorum); the audit
  log is append-only.
- On-chain `BatchDisburser` caps backstop the off-chain engine (ADR-0009) — independent
  layers must both fail for a loss.

## Related
- [ADR-0002](0002-custodial-vs-noncustodial.md) — custodial model these fail-safes bound.
- [ADR-0003](0003-mpc-vs-hsm.md) — the hot/warm/cold tiers the policy routes to and re-checks.
- [ADR-0007](0007-idempotency-and-exactly-once.md) — signer-side idempotency / anti-replay binding.
- [ADR-0009](0009-transaction-batching-and-throughput.md) — on-chain `BatchDisburser` cap as defense in depth.
- [ADR-0010](0010-redis-state-and-caching.md) — atomic velocity store, nonce guard, persisted kill-switch.
- Architecture: [`08-security-wallets.md`](../architecture/08-security-wallets.md), [`04-microservices.md`](../architecture/04-microservices.md).
</content>
