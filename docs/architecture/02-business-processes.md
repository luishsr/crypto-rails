# 02 — Business Processes

> The end-to-end processes that realize the capabilities in
> [`01-business-capabilities.md`](01-business-capabilities.md). Each is described by
> its trigger, the services / events / gRPC calls it touches, its failure and
> compensation paths, and its SLAs. Diagrams here must agree exactly with
> [`00-overview.md`](00-overview.md), the protos, and the event registry.

Six processes: (a) crypto deposit, (b) crypto withdrawal saga, (c) reorg recovery,
(d) warm/cold approval ceremony, (e) end-of-day reconciliation, (f) staking.

Notation: `topic.name` is a Kafka fact; `Service.Method` is a gRPC command. Every
state mutation is idempotent on a deterministic key (envelope `idempotencyKey`); see
[`05-event-processing.md`](05-event-processing.md).

---

## (a) Crypto deposit — chain → ledger

**Trigger:** an inbound transfer lands at a user's deposit address and is included
in a block. **Outcome:** the customer's `USER_WALLET` balance reflects the funds —
first as `pending_incoming`, then as `available` after per-asset finality.

```mermaid
sequenceDiagram
  autonumber
  participant C as Chain
  participant NG as node-gateway
  participant IDX as chain-indexer
  participant W as wallet
  participant K as Kafka
  participant ORCH as crypto-orchestrator
  participant LED as ledger-core

  C->>NG: block N (eth_getLogs / getblock)
  NG-->>IDX: block + txs
  IDX->>W: ResolveAddress(chain,address)
  W-->>IDX: { userId, asset, kind=DEPOSIT }
  IDX->>K: chain.deposit.detected {userId, amount, 1 conf, requiredConfirmations}
  K->>ORCH: detected
  ORCH->>LED: PostTransaction (OMNIBUS_HOT → USER_WALLET pending_incoming)
  Note over IDX: tip advances each poll tick
  loop until tip-N+1 >= requiredConfirmations
    C->>NG: new tip
  end
  IDX->>K: chain.deposit.confirmed {userId, amount}
  K->>ORCH: confirmed
  ORCH->>LED: PostTransaction (pending_incoming → available)
```

**Steps & contracts.** Detection resolves `address → userId` via
`WalletService.ResolveAddress` (Redis-cached, see [`09-high-load.md`](09-high-load.md));
attribution failure (`userId=""`) means *not ours, ignore*. The detected post and
the confirmed post are **two separate balanced transactions**, both idempotent on
`(chain, txHash, vout|logIndex)`, so at-least-once Kafka redelivery is a no-op.

**Finality is per-asset config**, not a constant (`chain-indexer/src/core/finality.ts`):
ETH 12, BSC 15, Polygon 128, BTC 3, LTC 6.

**Failure / compensation.** If block N is orphaned *before* confirmation, the
pending deposit is dropped and no `confirmed` ever fires — see process (c). A
confirmed (final) credit lives below the reorg horizon and is never reversed.

**SLA.** Detected→user-visible: < 1 block after inclusion (seconds–minutes).
Confirmed→spendable: the finality wall-clock above (BSC ~45 s … Polygon ~4.5 min).

---

## (b) Crypto withdrawal — the saga (ledger → chain)

**Trigger:** `withdrawal.requested` (emitted by the Banking API after KYC/limit
validation). **Outcome:** funds leave custody on-chain exactly once, and the ledger
reservation is committed; or the reservation is released and nothing moves.

The orchestrator drives an explicit, **persisted** state machine
(`crypto-orchestrator/src/core/withdrawalSaga.ts`); `status` lives in Redis and the
next step is a *pure* function of it (`withdrawalPlan.ts`), which is what makes a
mid-saga crash restart-safe.

```mermaid
sequenceDiagram
  autonumber
  participant API as Banking API
  participant K as Kafka
  participant ORCH as crypto-orchestrator
  participant LED as ledger-core
  participant GAS as gas-oracle
  participant SIGN as signing-service
  participant NG as node-gateway
  participant IDX as chain-indexer

  API->>K: withdrawal.requested {amount, toAddress, maxNetworkFee}
  K->>ORCH: requested
  ORCH->>LED: Reserve(principal + maxNetworkFee)
  LED-->>ORCH: reservationId   (USER_WALLET → IN_FLIGHT)
  ORCH->>GAS: estimate fee / select UTXOs
  GAS-->>ORCH: fee quote / inputs
  alt amount < warm threshold (HOT)
    ORCH->>SIGN: Sign (tier=HOT)
    SIGN-->>ORCH: signature
  else WARM / COLD
    ORCH->>SIGN: RequestApproval
    SIGN-->>ORCH: 412 + approval_id
    Note over ORCH: saga parks at awaiting_approval (process d)
    SIGN->>K: signing.approval.granted
    K->>ORCH: granted → ORCH->>SIGN: Sign (returns cached sig)
  end
  ORCH->>K: withdrawal.signed
  ORCH->>NG: eth_sendRawTransaction / sendrawtransaction
  ORCH->>K: withdrawal.broadcast {txHash, nonceOrSequence}
  IDX->>K: withdrawal.confirmed {txHash, actualNetworkFee}
  K->>ORCH: confirmed
  ORCH->>LED: CommitReservation(actualFee, txHash)
  Note over LED: IN_FLIGHT → OMNIBUS_HOT + NETWORK_FEE; refund (maxFee−actualFee)
```

**State machine** (from the orchestrator README):

```mermaid
stateDiagram-v2
  [*] --> requested : withdrawal.requested
  requested --> reserved : Ledger.Reserve(principal + maxNetworkFee)
  reserved --> awaiting_approval : WARM/COLD → Signing.RequestApproval
  reserved --> signed : HOT → Signing.Sign
  awaiting_approval --> signed : signing.approval.granted → Signing.Sign
  signed --> broadcast : node-gateway broadcast + emit withdrawal.broadcast
  broadcast --> confirmed : withdrawal.confirmed → Ledger.CommitReservation
  broadcast --> released : withdrawal.failed → Ledger.ReleaseReservation
  reserved --> released : gas spike > maxFee / policy reject (compensate)
  signed --> released : broadcast refused by node (compensate)
  confirmed --> [*]
  released --> [*]
```

**Why reserve first.** A withdrawal must never double-spend a balance while an
on-chain tx is pending and only probabilistically final. `Reserve` debits
`USER_WALLET` and credits `IN_FLIGHT`, fencing **principal + maxNetworkFee
together** so a gas spike between request and broadcast can neither eat the
principal nor overdraw the wallet.

**Idempotency keys.** `Reserve`/`Sign` on `withdrawal:<id>:reserve|sign`;
`Commit`/`Release` on the reservation id (`<rsv>:commit` / `<rsv>:release`). A
duplicate `withdrawal.requested` enters `store.create()` (no-op if the row exists)
and re-drives from the current status — never double-reserving or double-sending.

**Failure / compensation paths.**

| Failure point | Detection | Compensation |
|---|---|---|
| Gas estimate exceeds `maxNetworkFee` | orchestrator / signer gas-spike guard | `ReleaseReservation`, emit `withdrawal.failed{reason:policy_rejected}` |
| Policy rejection (cap/allowlist/fat-finger) | `signing-service` policy engine | `ReleaseReservation`, `withdrawal.failed{policy_rejected}` |
| Node refuses broadcast | `node-gateway` hard error | `ReleaseReservation`, `withdrawal.failed` |
| Tx dropped (not mined within TTL) | `chain-indexer` withdrawalWatcher | `withdrawal.failed{dropped}` → `ReleaseReservation` |
| Tx replaced (same `from,nonce`, RBF/cancel) | withdrawalWatcher | `withdrawal.failed{replaced}` → `ReleaseReservation` |
| Reverted on-chain | indexer | `withdrawal.failed{reverted}` → `ReleaseReservation` |

`ReleaseReservation` is idempotent on the reservation's terminal state, so a *later*
duplicate `withdrawal.failed` collapses to a no-op. Releasing after commit is
illegal (`ErrReservationClosed` → `FAILED_PRECONDITION`), not a silent reversal.

**SLA.** HOT path: request→broadcast in seconds (sub-second signer, fee estimate
cached < 1 block). Confirmation follows finality (per-asset). WARM/COLD: bounded by
human quorum — minutes (warm) to a scheduled ceremony (cold).

---

## (c) Reorg recovery

**Trigger:** the indexer ingests a block whose `parentHash` does not match the hash
it stored at `height-1`. **Outcome:** orphaned blocks are unwound, still-pending
deposit credits whose blocks vanished are reversed, and no *final* credit is ever
touched.

```mermaid
flowchart TD
  A[new block H, parentHash P] --> B{stored hash at H == this hash?}
  B -- yes --> KNOWN[already have it · no-op]
  B -- no --> C{stored hash at H-1 exists?}
  C -- no --> GAP[gap · cold start · accept]
  C -- yes --> D{stored hash at H-1 == P?}
  D -- "yes, nothing at H" --> EXT[linear extension · ingest]
  D -- "yes, other block at H" --> ONE[1-block tip replacement<br/>ancestor = H-1]
  D -- no --> W[walk new branch back via parentHash]
  W --> E{stored hash at cursor == cursor hash?}
  E -- no --> F[descend to parentHash] --> E
  E -- yes --> ANC[common ancestor found]
  ONE --> R
  ANC --> R[emit chain.reorg.detected<br/>depth · newTip · orphanedTxHashes]
  R --> RW[rewind cursor + history + pending deposits to ancestor]
  W -. runs off buffer floor .-> BB[beyondBuffer = true · PAGE OPERATOR]
```

**Steps.** `chain-indexer` walks the new branch backward to the common ancestor,
emits `chain.reorg.detected{ depth, newTipHash, newTipNumber, orphanedTxHashes }`
(keyed by `chain`, retained 90 d as incident-grade facts), and rewinds its cursor,
block history, and pending-deposit set to the ancestor.

The `crypto-orchestrator` consumes the reorg fact and issues a **compensating**
`PostTransaction` that reverses any still-*pending* credit whose block was orphaned.
Confirmed credits live below the reorg horizon (the per-asset finality depth) and
are deliberately untouched — that is the entire point of the two-phase deposit.

A withdrawal in an orphaned block is handled by the normal dropped/replaced path
(process b): it returns to the mempool and either re-mines or is failed by the
watcher.

**Failure / escalation.** A reorg deeper than the per-chain `historyDepth` ring
buffer sets `beyondBuffer` — blocks we may have already treated as *final* could be
invalid. This is an **incident, not a routine rollback**: the indexer pages an
operator rather than silently reversing settled value.

**SLA.** Detection within one poll tick of the divergent block. Compensation posts
within the orchestrator's normal consume latency. `beyondBuffer` → human SLA (page).

---

## (d) Warm / cold withdrawal approval ceremony

**Trigger:** a withdrawal whose amount routes to **WARM** or **COLD**, or any
request the signer's policy escalates to human quorum. **Outcome:** a quorum of
*distinct, authorised* operators approves, the signature completes, and the parked
saga resumes — or the request is rejected and the saga compensates.

```mermaid
sequenceDiagram
  autonumber
  participant ORCH as crypto-orchestrator
  participant SIGN as signing-service
  participant OPS as Operators (n distinct)
  participant K as Kafka

  ORCH->>SIGN: Sign / RequestApproval (tier WARM|COLD)
  SIGN->>SIGN: tier recheck (refuse downgrade) + policy engine
  SIGN-->>ORCH: FAILED_PRECONDITION + approval_id
  Note over ORCH: saga status = awaiting_approval (persisted)
  OPS->>SIGN: approve(approval_id, operator=alice)
  Note over SIGN: append-only audit; quorum not yet met
  OPS->>SIGN: approve(approval_id, operator=bob) [WARM needs 2, COLD 3]
  SIGN->>SIGN: quorum met → MPC/HSM sign → cache signature idempotently
  SIGN->>K: signing.approval.granted {approvalId, withdrawalId, tier, approvers}
  K->>ORCH: granted
  ORCH->>SIGN: Sign (idempotency hit → returns cached signature)
  ORCH->>ORCH: status → signed → broadcast (rejoin process b)
```

**Why this shape.** The signer is the custody boundary: callers express *intent*,
the signer enforces *policy* and holds keys, so a compromise of the orchestrator
cannot mint a withdrawal. **Dual-control** means one operator (or one stolen
credential) can never reach quorum: WARM requires ≥ 2 distinct operators, COLD an
air-gapped HSM ceremony with ≥ 3. The signer **recomputes the required tier** and
refuses `requested < required` (`TIER_DOWNGRADE`), so the orchestrator cannot route
a large transfer through the low-blast-radius hot key.

**Idempotency / replay.** The completed signature is cached on `idempotency_key`;
the orchestrator's re-`Sign` after the grant returns the *same* signature — never a
second one at a new nonce (which would be an on-chain double-spend). Reusing a key
for a *different* payload is refused (`REPLAY_PAYLOAD_MISMATCH`).

**Failure paths.** Operator rejection, kill-switch engaged, or any policy failure →
the signer never grants; the orchestrator times out `awaiting_approval`, releases
the reservation, and emits `withdrawal.failed{policy_rejected}`. Every queue,
sign-off, grant and rejection is written to the append-only audit log.

**SLA.** Bounded by humans, not machines: WARM target minutes (operators online,
paged); COLD bounded by a scheduled ceremony window. The saga holds the reservation
the entire time, so the customer's balance is fenced but not lost.

---

## (e) End-of-day reconciliation

**Trigger:** scheduled (per chain, at/after each chain's daily settlement window),
plus continuous streaming checks. **Outcome:** a proof that, per asset,
`Σ ledger custody balances == Σ on-chain controlled-address balances`, with every
break booked to `SUSPENSE` and routed to case management.

```mermaid
flowchart LR
  subgraph SOURCES
    CDC[ledger.posting.recorded<br/>outbox CDC] --> LH[(Lakehouse<br/>silver: balances)]
    NG[node-gateway<br/>on-chain balances per address] --> LH
    W[wallet<br/>address inventory] --> LH
  end
  LH --> RECON{per-asset:<br/>Σ ledger == Σ on-chain?}
  RECON -- match --> OK[green · daily attestation]
  RECON -- break --> BRK[classify break:<br/>timing / missed deposit / fee drift / unknown]
  BRK --> SUS[ledger-core PostTransaction<br/>→ SUSPENSE leg]
  SUS --> CASE[Compliance / Case mgmt]
```

**Steps.** The reconciliation job (runs in the data platform,
[`06-data-lake.md`](06-data-lake.md)) derives ledger custody balances by summing the
immutable `ledger.posting.recorded` CDC feed (balances are never stored — a `SUM`
over an append-only journal cannot drift). It reads on-chain balances for every
omnibus and forwarder address via `node-gateway`, and the address inventory from
`wallet`. It compares per asset.

**Break classification.** Most "breaks" are **timing**: a deposit detected but not
yet confirmed, or a withdrawal broadcast but not yet final — these net out within a
finality window and are tolerated with a band. Genuine breaks (a credited deposit
with no on-chain match, a fee paid that the ledger didn't record) are booked to
`SUSPENSE` via a balanced `PostTransaction` and handed to investigation. `SUSPENSE`
is itself a ledger account, so the books *stay balanced while the discrepancy is
open* — the unknown is quarantined, not hidden.

**Why it's trustworthy.** The ledger is append-only and `UPDATE`/`DELETE`-blocked at
the database, so reconciliation compares an immutable record against the chain; an
operator cannot rewrite history to make a break disappear.

**SLA.** Daily attestation produced within the post-window batch SLA (target < 1 h
after each chain's cutoff). Streaming band-checks run continuously; a hard break
older than one finality window pages.

---

## (f) Staking — high level

**Trigger:** a customer opts to stake an eligible asset (e.g. ETH, or a PoS asset).
**Outcome:** principal moves to a `STAKED` state, rewards accrue, and unbonding is
tracked through to liquidity — all as balanced ledger transactions, all signed
through the custody tiers. **Maturity: Later** (designed-for; see
[`01-business-capabilities.md`](01-business-capabilities.md)).

```mermaid
sequenceDiagram
  autonumber
  participant API as Banking API
  participant ORCH as crypto-orchestrator
  participant SIGN as signing-service
  participant NG as node-gateway
  participant LED as ledger-core
  participant K as Kafka

  API->>ORCH: stake.requested {asset, amount}
  ORCH->>LED: Reserve(amount)  (USER_WALLET → IN_FLIGHT)
  ORCH->>SIGN: Sign delegate/deposit tx (WARM/COLD by size)
  SIGN-->>ORCH: signature (or approval ceremony)
  ORCH->>NG: broadcast delegate tx
  NG-->>ORCH: included
  ORCH->>LED: CommitReservation → STAKED treasury account
  loop reward epochs
    K->>ORCH: staking.reward.observed (indexer)
    ORCH->>LED: PostTransaction (reward → USER_WALLET + FEE_INCOME cut)
  end
  Note over ORCH,LED: unstake → unbonding period → Release/credit on liquidity
```

**Why it reuses existing machinery.** Staking is a withdrawal-shaped saga (reserve →
sign → broadcast → commit) plus a reward-accrual stream and an unbonding timer. The
new domain states are `STAKED` and `UNBONDING`, modelled today as dedicated treasury
accounts so the double-entry invariant still holds. Slashing is a compensating debit.

**SLA.** Stake/unstake submission: same as withdrawal HOT/WARM. Unbonding liquidity:
protocol-defined (days–weeks) and tracked explicitly, not assumed.

## Cross-links

- Capabilities these processes realize → [`01-business-capabilities.md`](01-business-capabilities.md)
- Objects & lifecycles (Reservation, Saga, ChainEvent) → [`03-business-objects.md`](03-business-objects.md)
- Services involved → [`04-microservices.md`](04-microservices.md)
- Event/idempotency mechanics → [`05-event-processing.md`](05-event-processing.md)
- Approval/custody internals → [`08-security-wallets.md`](08-security-wallets.md)
- ADRs: `0002-custodial-vs-noncustodial.md`, `0003-mpc-vs-hsm.md`, `0005-double-entry-ledger-postgres.md`
