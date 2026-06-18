# crypto-orchestrator

The **high-throughput saga engine** that bridges the asynchronous event world to
the synchronous ledger and signer over gRPC. It owns the two core money-movement
flows of Crypto Rails: deposits (chain → ledger) and withdrawals (ledger → chain).

> The chain is the source of truth for **facts**; the ledger is the source of
> truth for **value** (`docs/architecture/00-overview.md`). The orchestrator
> consumes *facts* (`*.detected`, `*.confirmed`, `*.requested`, `reorg.detected`,
> `approval.granted`) and issues *commands* (gRPC `Reserve`/`Commit`/`Release`/
> `PostTransaction`, `Sign`). It never moves value on a single unconfirmed signal.

## Why this service is the centerpiece

A bank is synchronous and ACID; a blockchain is asynchronous and only
*probabilistically* final. The orchestrator is the state machine that lets those
two worlds cooperate without either corrupting the other: it **reserves** value
before touching the chain, **commits** on finality, **releases** on failure, and
treats reorgs as a routine compensation rather than an incident.

## Withdrawal saga (Flow 2) — the state machine

`src/core/withdrawalSaga.ts` is an explicit, **persisted** state machine. `status`
lives in Redis (`src/io/sagaStore.ts`); the forward driver loops over a **pure**
plan (`nextAction`, `src/core/withdrawalPlan.ts`), executing one effect and
persisting before the next read. That is what makes it restart-safe.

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

Tier is chosen from the amount (`chooseTier`): small → **HOT** (online MPC,
automated policy), larger → **WARM** (MPC + approver quorum), largest → **COLD**
(air-gapped HSM ceremony). Thresholds are injected policy data (`StaticTierPolicy`),
tunable by risk without a redeploy. WARM/COLD park at `awaiting_approval` until the
asynchronous `signing.approval.granted` fact unblocks signing.

## Deposit saga (Flow 1)

Two-phase so we are reorg-safe (`src/core/depositSaga.ts`):

1. `chain.deposit.detected` → `PostTransaction` crediting the user's
   `pending_incoming` bucket from the hot pool (user sees pending funds at once).
2. `chain.deposit.confirmed` → `PostTransaction` sweeping pending → spendable.
3. `chain.reorg.detected` → a **compensating** `PostTransaction` reverses any
   still-pending credit whose block was orphaned. Confirmed (final) credits live
   below the reorg horizon and are never touched.

## Restart-safety & at-least-once idempotency (the headline)

Kafka is at-least-once and the process can crash mid-saga. Three layers make every
handler safe to re-run:

1. **Durable state, pure plan.** All progress is the persisted `status`. After a
   crash we reload the row and `nextAction` points at the correct next step. The
   driver commits one step at a time, so a crash only ever lands cleanly *between*
   two committed steps.
2. **Deterministic idempotency keys** (`src/core/idempotency.ts`). Every command
   is keyed only from the withdrawal/deposit identity: `Reserve`/`Sign` on
   `withdrawal:<id>:reserve|sign`, `Commit`/`Release` on the reservation id,
   deposit posts on `(chain, txHash, vout|logIndex)`. A replay reuses the key and
   the ledger/signer returns the original result instead of acting twice.
3. **Create-if-absent + status guards.** A duplicate `withdrawal.requested` enters
   `store.create()` (a no-op when the row exists) and re-drives from the current
   status — never double-reserving or double-sending. `onConfirmed`/`onFailed`/
   `onApprovalGranted` short-circuit on a terminal/already-advanced status.

**Compensation** runs whenever a forward step fails *after* funds were reserved
(gas spike beyond the authorised max fee, a hard policy rejection, or a broadcast
the node refuses): `ReleaseReservation` hands the held funds back, then we emit
`withdrawal.failed`. Because release is idempotent on the reservation, a later
`withdrawal.failed` from the indexer collapses to a no-op.

Partition keys are `userId` for the withdrawal/deposit facts, so a single user's
saga is processed serially on one partition (overview.md ordering rule).

## Transaction batching (high RPS)

`src/core/batcher.ts` aggregates outbound EVM transfers / UTXO payouts within a
window into batched transactions (multicall / batched outputs). It amortises the
fixed per-tx cost — EVM's 21,000-gas base + one nonce + one broadcast round-trip,
UTXO's input + overhead vBytes — across N payouts, which is what lets a single hot
key sustain a high payout rate. **Backpressure** is built in: `maxInFlightBatches`
caps concurrent flushes and `maxQueueDepth` makes `submit()` *await* a free slot,
so a slow chain applies backpressure to producers instead of growing memory.

## gRPC client abstraction

`src/grpc/{ledger,signing}.ts` are hand-written TypeScript mirrors of the protos.
The saga depends on these **interfaces**, never on transport: in CI `buf generate`
(`buf.gen.yaml`) produces the connect-es clients, and `src/grpc/connectClient.ts`
adapts them (it also works standalone by speaking Connect's JSON variant over
`fetch`). Tests inject in-memory fakes and run with zero network.

## Layout

```
src/core/   money · idempotency · sagaState · withdrawalPlan · tierPolicy
            withdrawalSaga (the machine) · depositSaga · batcher · txBuilder
src/grpc/   ledger · signing (interfaces) · errors · connectClient
src/io/     sagaStore · pendingCreditStore · publisher · gasOracle · broadcaster
            txBuilder · consumer · logger
```

## Run

```bash
npm run build -w @crypto-rails/crypto-orchestrator
npm test  -w @crypto-rails/crypto-orchestrator   # vitest: saga happy/redelivery/compensation, batcher, deposit
```

Config via env: `KAFKA_BROKERS`, `REDIS_URL`, `LEDGER_URL`, `SIGNING_URL`,
`GAS_ORACLE_URL`, `NODE_GATEWAY_URL`, `HOT_ADDRESS_<CHAIN>`.
