# signing-service

> The custody boundary. **The only component in Crypto Rails permitted to produce
> a signature over custodied value.** It owns the keys (MPC shares + HSM), enforces
> a data-driven policy engine, routes every request to a hot/warm/cold tier, and
> brokers the asynchronous human-quorum approval workflow.

It is deliberately isolated — its own network segment, deploy cadence and on-call —
so that **compromise of the orchestration layer can never directly mint a
withdrawal** (overview.md convention #5; `signing.proto` preamble). Callers express
*intent*; the signer enforces *policy* and holds the keys.

- Port `50052` (gRPC in prod; a local HTTP shim here so it runs with `curl`).
- Implements `proto/signing/v1/signing.proto`: `Sign`, `RequestApproval`, `GetPolicy`.
- Emits exactly one event: `signing.approval.granted` (consumed by the orchestrator
  to wake a parked withdrawal saga).

## Custody tier model

Latency, blast radius and approval requirements differ sharply per tier. Tier is
chosen **from the amount + asset** and then independently re-checked by the signer —
the caller cannot route a large transfer through a lower-blast-radius key.

```mermaid
flowchart TD
  R[SignRequest<br/>amount, asset, dest] --> ROUTE{routeRequiredTier<br/>amount vs per-asset thresholds}
  ROUTE -->|amount &lt; warm| HOT
  ROUTE -->|warm ≤ amount &lt; cold| WARM
  ROUTE -->|amount ≥ cold| COLD

  subgraph HOT[HOT tier]
    H1[online MPC t-of-n]
    H2[fully automated within caps]
    H3[small per-tx &amp; daily caps]
  end
  subgraph WARM[WARM tier]
    W1[online MPC t-of-n]
    W2[+ operator quorum dual-control]
    W3[higher caps]
  end
  subgraph COLD[COLD tier]
    C1[air-gapped HSM PKCS#11]
    C2[manual ceremony, 3-of-N humans]
    C3[treasury / large movements]
  end
```

| Tier | Backend | Automation | Approvals | Use |
|---|---|---|---|---|
| HOT  | `MpcSigner` (threshold-ECDSA) | automatic within caps | 0 | routine user withdrawals |
| WARM | `MpcSigner` (higher t-of-n) | quorum-gated | ≥ 2 distinct operators | larger withdrawals |
| COLD | `HsmSigner` (PKCS#11) | manual ceremony | ≥ 3 distinct operators | treasury / omnibus rebalancing |

### Custody backends (`src/custody/`)

- **`MpcSigner`** simulates an online threshold-ECDSA cluster (GG20 / CMP / DKLs).
  The key is Shamir-split into `n` shares (`src/core/secp256k1.ts`), each held by a
  separate `MpcNode`; signing needs a quorum of `t`. Fewer than `t` shares reveal
  nothing about the key. **Simulation boundary:** a real cluster never assembles the
  key — it runs an interactive MtA/ZK protocol and emits `(r,s)` while shares stay
  put; here the ceremony Lagrange-reconstructs the scalar in-process *only* to
  produce a real, verifiable secp256k1 signature. The share/threshold math is
  genuine; the in-process reconstruction is the illustrative shortcut.
- **`HsmSigner`** simulates a FIPS-140 PKCS#11 device for the cold tier. The key is
  a non-extractable token object (`CKA_SENSITIVE`, `CKA_EXTRACTABLE=false`); the
  host sends a digest in and gets `(r,s)` out via `C_SignInit(CKM_ECDSA)`/`C_Sign`.

Both emit **real** secp256k1 signatures via Node `crypto`, with EIP-2 low-`s`
normalisation. (One documented shortcut: Node's high-level ECDSA applies an inner
SHA-256, so we sign `SHA-256(sighash)`; a production chain signer signs the 32-byte
sighash directly. The signature is cryptographically valid either way.)

## Policy decision flow

Policy is **data, not code** (proto `Policy`, a signed/immutable artifact): risk can
retune limits without redeploying the signer. The order of controls is itself a
security property.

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
  G5 -->|yes| XF[FAT_FINGER_*]
  G5 -->|no| Q{warm/cold or approvals ≥ 2?}

  Q -->|yes| QUEUE[queue approval · FAILED_PRECONDITION + approval_id]
  Q -->|no| SIGN[nonce-guard → atomic velocity reserve → SIGN → cache]
  QUEUE --> APPROVE[quorum of distinct operators]
  APPROVE --> EMIT[emit signing.approval.granted + complete signature]
```

## Async approval workflow

`RequestApproval` (or a WARM/COLD `Sign`) queues an `ApprovalRequest` and returns an
`approval_id`. A **quorum of distinct, authorised operators** must each sign off
(dual-control — one person can never reach quorum). On the call that completes the
quorum the service completes the signature, caches it idempotently, and emits
`signing.approval.granted{ approvalId, withdrawalId, tier, approvers }`. The
orchestrator's parked saga consumes that and re-calls `Sign`, which now returns the
completed signature from the idempotency cache. Every step — queue, each sign-off,
grant, and every rejection — is written to an **append-only audit log** (`/v1/audit`).

## Threat model

Each fail-safe names the threat it defends (see inline comments for detail):

| Control | Threat defended | Implementation |
|---|---|---|
| **Tier routing + downgrade refusal** | orchestrator (compromised/buggy) routes a large transfer through the low-blast-radius hot key | `core/tier.ts`; signer recomputes required tier, refuses `requested < required` |
| **Per-tx cap** | a single oversized withdrawal | `core/policy.ts` |
| **Daily velocity cap** | "many small withdrawals" drain that each pass the per-tx check; TOCTOU race on the counter | `io/velocityStore.ts` — **atomic** reserve (WATCH/MULTI, bigint, no INCRBY overflow) |
| **Destination allowlist** | swapped/poisoned payout address on treasury movements | `core/policy.ts` |
| **Fat-finger guard** | operator/UI error: amount off by orders of magnitude ("18 extra zeros") | `core/fatFinger.ts` — absolute bound + robust median-outlier |
| **Gas-spike guard** | signing a tx whose fee was estimated during a spike / tampered downstream (fees are also custodied value) | `core/policy.ts` vs per-asset ceiling |
| **Idempotency / replay** | a retried saga produces a *second* signature at a new nonce → on-chain double-spend | `io/idempotencyStore.ts` — first signature cached; replay returns it, never re-signs |
| **Anti-replay payload binding** | same `idempotency_key` reused to extract a signature over a *different* transaction | request fingerprint stored with the signature (`REPLAY_PAYLOAD_MISMATCH`) |
| **Nonce/anti-replay guard** | same signing payload (which encodes the nonce) authorised under two different keys | `io/nonceGuard.ts` — bind each sighash digest to exactly one key (`REPLAY_SIGHASH_REUSE`) |
| **Dual-control quorum** | a single insider (or a single compromised credential) authorising a large movement | `core/approvals.ts` — distinct authorised operators only |
| **Global kill-switch** | active incident (suspected key compromise, runaway orchestrator) | `io/killSwitch.ts` — Redis flag halts ALL signing, survives a restart |
| **Append-only audit log** | "who authorised this, and why?" during an incident / audit | `core/approvals.ts` — append + read only, no mutate/delete surface |

### Residual risks / honest limitations
- The MPC reconstruction and the HSM token are **simulations** of the real
  primitives (see the custody section) — keys transit the managed heap, which a
  production deployment with a real MPC cluster / HSM would never allow.
- `v` (EVM recovery id) is a parity-tracked placeholder; a real signer derives it
  from the `R` point. UTXO inputs correctly carry `v=0`.
- The local entrypoint wires in-memory ports; Redis/Kafka implementations are
  provided and drop-in (`Redis*`/`KafkaPublisher`).

## Architecture (ports & adapters)

```
src/
  grpc/signing.ts        proto-mirror types + transport-agnostic handler contract
  core/
    service.ts           SigningService — orchestrates every control, in fixed order
    tier.ts              amount/asset → required tier + downgrade refusal
    policy.ts            PURE policy engine (caps, allowlist, gas-spike, fat-finger)
    fatFinger.ts         absolute bound + robust median outlier
    approvals.ts         quorum manager + operators + append-only audit log
    fingerprint.ts       request fingerprint + signature (de)serialisation
    secp256k1.ts         scalar-field math + Shamir Secret Sharing (t-of-n)
    errors.ts            typed SigningError (gRPC status + stable reason code)
  custody/
    signer.ts            CustodySigner interface + shared ECDSA primitive
    mpcSigner.ts         simulated threshold-ECDSA cluster (hot/warm)
    hsmSigner.ts         simulated PKCS#11 device (cold)
  io/                    injected ports: velocity, idempotency, kill-switch,
                         nonce-guard, history, publisher (in-memory + Redis/Kafka)
```

## Run it locally

```bash
npm run -w @crypto-rails/signing-service build
PORT=50052 node services/signing-service/dist/src/index.js

# A HOT withdrawal (signs immediately):
curl -s localhost:50052/v1/sign -d '{
  "idempotencyKey":"saga-1","tier":"hot","family":"evm","chain":"ethereum",
  "fromAddress":"0xomnibus","toAddress":"0xuser","amountMinor":"500000000000000000",
  "asset":"ETH","maxFeeMinor":"10000000000000000",
  "sighashes":["'"$(head -c32 /dev/urandom | base64)"'"],"context":{"user_id":"u1"}}'

# A WARM withdrawal returns 412 + approval_id; then two operators approve:
#   curl -s localhost:50052/v1/approvals/<id>/approve -d '{"operatorId":"ops-alice"}'
#   curl -s localhost:50052/v1/approvals/<id>/approve -d '{"operatorId":"ops-bob"}'
```

## Tests

`npm run -w @crypto-rails/signing-service test` — pure, no network. Covers policy
caps, allowlist, daily velocity, fat-finger reject, tier-downgrade refusal,
dual-control quorum + event emission, idempotent replay + anti-replay, kill-switch,
and real secp256k1 signature verification from both the MPC and HSM backends.
