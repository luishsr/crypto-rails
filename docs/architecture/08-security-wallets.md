# 08 — Security & Wallet Custody

> The custody architecture: hot/warm/cold tiers, MPC vs HSM, the key ceremony, the
> `signing-service` policy engine and its fail-safes, the deposit-forwarder/CREATE2
> pattern, the threat model, separation of duties, and the withdrawal approval flow.
> Pairs with ADR-`0002-custodial-vs-noncustodial.md`, `0003-mpc-vs-hsm.md`,
> `0011-signing-policy-and-failsafes.md`.

The custody boundary is the `signing-service`: **the only component in Crypto Rails
permitted to produce a signature over custodied value.** It is deliberately isolated
— own network segment, deploy cadence, on-call — so a compromise of the orchestration
layer can never directly mint a withdrawal (overview convention #5). Callers express
*intent*; the signer enforces *policy* and holds the keys.

## Custody tiers — caps, automation, blast radius

Tier is chosen **from the amount + asset** and then **independently re-checked** by
the signer; the caller cannot route a large transfer through a lower-blast-radius key.

| Tier | Backend | Automation | Approvals | Caps | Use |
|---|---|---|---|---|---|
| **HOT** | `MpcSigner` (threshold-ECDSA) | automatic within caps | 0 | small per-tx & daily | routine user withdrawals |
| **WARM** | `MpcSigner` (higher t-of-n) | quorum-gated | ≥ 2 distinct operators | higher | larger withdrawals |
| **COLD** | `HsmSigner` (PKCS#11, air-gapped) | manual ceremony | ≥ 3 distinct operators | treasury-scale | treasury / omnibus rebalancing |

```mermaid
flowchart TD
  R[SignRequest<br/>amount, asset, dest] --> ROUTE{routeRequiredTier<br/>amount vs per-asset thresholds}
  ROUTE -->|amount &lt; warm| HOT
  ROUTE -->|warm ≤ amount &lt; cold| WARM
  ROUTE -->|amount ≥ cold| COLD

  subgraph HOT[HOT]
    H1[online MPC t-of-n]
    H2[automated within caps]
    H3[small caps · small float]
  end
  subgraph WARM[WARM]
    W1[online MPC higher t-of-n]
    W2[+ operator quorum]
    W3[higher caps]
  end
  subgraph COLD[COLD]
    C1[air-gapped HSM PKCS#11]
    C2[3-of-N human ceremony]
    C3[treasury / large moves]
  end
```

**Blast radius is the design variable.** The hot wallet holds only as much float as
routine outflow needs (minutes-to-hours of volume); its small per-tx and daily caps
bound the loss if the online key is compromised. Warm raises caps but inserts humans.
Cold is air-gapped and ceremonial — the bulk of assets, never reachable by software
alone. **Funds flow up the tiers for safety and down for liquidity:**

```mermaid
flowchart LR
  subgraph onchain["On-chain custody"]
    FWD[Deposit forwarders<br/>per-user CREATE2 / HD leaf]
    HOTW[(OMNIBUS_HOT<br/>small float · automated)]
    COLDW[(OMNIBUS_COLD<br/>bulk · air-gapped)]
  end
  USERIN[User deposit] --> FWD
  FWD -- sweep --> HOTW
  HOTW -- withdrawals (HOT/WARM) --> USEROUT[User payout]
  HOTW -- excess over float cap --> COLDW
  COLDW -- top-up when hot low (COLD ceremony) --> HOTW
```

## MPC (threshold ECDSA) vs HSM

| | **MPC (threshold ECDSA)** — hot/warm | **HSM (PKCS#11)** — cold |
|---|---|---|
| Key existence | **never assembled**; Shamir-split into `n` shares, signing needs quorum `t` | single non-extractable token object (`CKA_SENSITIVE`, `CKA_EXTRACTABLE=false`) |
| Signing | interactive MtA/ZK protocol emits `(r,s)`; shares stay put | host sends digest in, gets `(r,s)` out (`C_SignInit(CKM_ECDSA)`/`C_Sign`) |
| Compromise to steal key | need `t` of `n` shares simultaneously | physical possession + device auth |
| Operational latency | low (online) | high (air-gapped, manual) |
| Best for | high-frequency, automatable, distributed-trust | rarely-moved bulk reserves, regulatory-grade |

**Tradeoff:** MPC removes the single point of compromise *and* keeps signing online
and automatable — ideal for hot/warm throughput. HSM gives a hardware root of trust
and air-gap for the bulk that should almost never move. We use **both**, matched to
tier (ADR-0002).

> **Simulation boundary (honest disclosure).** In this repo `MpcSigner`
> Lagrange-reconstructs the scalar in-process to emit a real, verifiable secp256k1
> signature — the *share/threshold math is genuine*, the in-process reconstruction is
> the illustrative shortcut a real cluster (GG20/CMP/DKLs) never does. `HsmSigner`
> simulates a FIPS-140 PKCS#11 token. Both emit real secp256k1 signatures (EIP-2
> low-`s`). Residual: keys transit the managed heap here; a production MPC/HSM never
> allows that. `v` (EVM recovery id) is a parity-tracked placeholder.

## Key ceremony

A cold key is born and used in a **ceremony** — a scripted, witnessed, audited
procedure, never an ad-hoc operation:

```mermaid
sequenceDiagram
  autonumber
  participant Q as Quorum (M-of-N officers)
  participant AG as Air-gapped HSM
  participant W as Witness / Auditor
  participant V as Vault (share custody)

  Note over Q,AG: GENERATION (offline room, no network)
  Q->>AG: initialize device, generate keypair on-device
  AG-->>Q: public key (export) · private key non-extractable
  AG->>V: backup shares to geographically split vaults (Shamir)
  W->>W: record serials, hashes, attendees (signed minutes)
  Note over Q,AG: USAGE (per cold signing)
  Q->>AG: present digest + M-of-N auth
  AG-->>Q: signature (r,s) · key never leaves device
  Note over Q,AG: ROTATION / RECOVERY
  Q->>V: reconstitute from threshold of vault shares (disaster only)
```

Properties: dual-control at every step, geographically split share custody, signed
minutes, and an append-only audit trail — so *"who authorised this key, and when"* is
always answerable.

## Policy engine & fail-safes

Policy is **data, not code** (proto `Policy`, a signed/immutable artifact, ADR-0011):
risk can retune limits without redeploying the signer. **The order of controls is
itself a security property** — kill-switch and idempotency precede any policy math,
which precedes any signing.

```mermaid
flowchart TD
  S[Sign / RequestApproval] --> K{kill-switch engaged?}
  K -->|yes| XK[ABORTED · KILL_SWITCH_ENGAGED]
  K -->|no| IDEM{idempotency hit?}
  IDEM -->|same payload| RET[return cached signature]
  IDEM -->|different payload| XR[ALREADY_EXISTS · REPLAY_PAYLOAD_MISMATCH]
  IDEM -->|miss| TIER{tier downgrade?}
  TIER -->|requested &lt; required| XT[INVALID_ARGUMENT · TIER_DOWNGRADE]
  TIER -->|ok| POL[pure policy engine]

  POL --> G1{max fee &gt; gas ceiling?}
  G1 -->|yes| XG[GAS_SPIKE]
  G1 -->|no| G2{amount &gt; per-tx cap?}
  G2 -->|yes| XP[PER_TX_CAP_EXCEEDED]
  G2 -->|no| G3{daily total + amount &gt; cap?}
  G3 -->|yes| XV[DAILY_VELOCITY_EXCEEDED]
  G3 -->|no| G4{allowlist required &amp; dest not listed?}
  G4 -->|yes| XA[DESTINATION_NOT_ALLOWLISTED]
  G4 -->|no| G5{fat-finger: absurd bound or outlier?}
  G5 -->|yes| XF[FAT_FINGER]
  G5 -->|no| Q{warm/cold or approvals ≥ 2?}

  Q -->|yes| QUEUE[queue approval · FAILED_PRECONDITION + approval_id]
  Q -->|no| SIGN[nonce-guard → atomic velocity reserve → SIGN → cache]
  QUEUE --> APPROVE[quorum of distinct operators]
  APPROVE --> EMIT[emit signing.approval.granted + complete signature]
```

The signer **fails closed**: any control that can't be satisfied means *don't sign*.

## Deposit-forwarder / CREATE2 custody pattern

Each user gets a **unique deposit address** so inbound funds attribute deterministically
(no shared-address memo fragility):

- **EVM:** a per-user **forwarder** contract address computed via **CREATE2** —
  deterministic from a salt (the user id) *before* deployment, so we can hand out the
  address without paying to deploy it. Deposits accumulate at the address; a **sweep**
  deploys-and-forwards (or a minimal-proxy forwards) the balance into `OMNIBUS_HOT`.
- **UTXO:** an **HD leaf** (`m/44'/60'/0'/0/idx`) derived xpub-only by `wallet` — no
  private key needed to *receive*. Sweeps consolidate leaves into the hot wallet via
  `gas-oracle` coin selection.

`wallet` holds **no private keys** (derivation is public-key only); the sweep
*transaction* is signed by `signing-service` like any other movement. ADR-0003 covers
why CREATE2 forwarders beat a single shared deposit address (attribution, sweep
batching, no key per address).

## Threat model & defenses

| Control | Threat defended | Implementation |
|---|---|---|
| **Tier routing + downgrade refusal** | compromised/buggy orchestrator routes a large transfer through the low-blast-radius hot key | `core/tier.ts`; signer recomputes required tier, refuses `requested < required` |
| **Per-tx cap** | a single oversized withdrawal | `core/policy.ts` |
| **Daily velocity cap** | many small withdrawals each passing per-tx; TOCTOU race on the counter | `io/velocityStore.ts` — **atomic** reserve (WATCH/MULTI, bigint, no overflow) |
| **Destination allowlist** | swapped/poisoned payout address on treasury moves | `core/policy.ts` |
| **Fat-finger guard** | operator/UI error off by orders of magnitude ("18 extra zeros") | `core/fatFinger.ts` — absolute bound + robust median-outlier |
| **Gas-spike guard** | signing a tx whose fee was estimated in a spike / tampered (fees are custodied value too) | `core/policy.ts` vs per-asset ceiling |
| **Idempotency / replay** | retried saga produces a *second* signature at a new nonce → on-chain double-spend | `io/idempotencyStore.ts` — first sig cached; replay returns it |
| **Anti-replay payload binding** | same key reused to extract a signature over a *different* tx | request fingerprint stored with the signature (`REPLAY_PAYLOAD_MISMATCH`) |
| **Nonce/sighash guard** | same payload (encodes nonce) authorised under two different keys | `io/nonceGuard.ts` — bind each sighash to exactly one key (`REPLAY_SIGHASH_REUSE`) |
| **Dual-control quorum** | a single insider / compromised credential authorising a large move | `core/approvals.ts` — distinct authorised operators only |
| **Global kill-switch** | active incident (suspected key compromise, runaway orchestrator) | `io/killSwitch.ts` — Redis flag halts ALL signing, survives restart |
| **Append-only audit log** | "who authorised this, and why?" during incident/audit | `core/approvals.ts` — append + read only |

## Separation of duties

```mermaid
flowchart LR
  ORCH[crypto-orchestrator<br/>builds intent · holds NO keys] -->|SignRequest| SIGN
  WAL[wallet<br/>derives addresses · holds NO keys] -.address.-> ORCH
  SIGN[signing-service<br/>holds keys · enforces policy] -->|signature| ORCH
  OPS[Operators<br/>approve · cannot build txs] -->|quorum| SIGN
  LED[ledger-core<br/>moves value records · cannot sign] -.balance.-> ORCH
```

No single role can both *originate* and *authorise* value movement: the orchestrator
builds intent but holds no keys; the signer holds keys but only acts on caps + quorum;
operators approve but don't build transactions; the ledger records value but cannot
sign. Compromise of any one component is insufficient to steal funds.

## Withdrawal approval flow

For WARM/COLD, `Sign`/`RequestApproval` returns `FAILED_PRECONDITION` + `approval_id`;
the saga parks at `awaiting_approval`. A **quorum of distinct, authorised operators**
each signs off (dual-control — one person can never reach quorum). On the completing
sign-off the signer produces the signature, caches it idempotently, and emits
`signing.approval.granted{approvalId, withdrawalId, tier, approvers}`. The parked saga
consumes it and re-calls `Sign`, which returns the cached signature — never a second
one. Full sequence in [`02-business-processes.md`](02-business-processes.md) §d.

## Cross-links

- Withdrawal saga & approval ceremony → [`02-business-processes.md`](02-business-processes.md)
- Signer as a service (SLOs, isolation) → [`04-microservices.md`](04-microservices.md)
- SigningRequest/Approval/Policy objects → [`03-business-objects.md`](03-business-objects.md)
- Custody capability → [`01-business-capabilities.md`](01-business-capabilities.md)
- ADRs: `0002-custodial-vs-noncustodial.md`, `0003-mpc-vs-hsm.md`, `0011-signing-policy-and-failsafes.md`
