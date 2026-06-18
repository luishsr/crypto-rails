import type { z } from "zod";
// Runtime import: these zod schemas are referenced via `typeof` to derive the
// payload types, which requires a value binding (not a type-only import).
import {
  WithdrawalRequested,
  WithdrawalConfirmed,
  WithdrawalFailed,
  SigningApprovalGranted,
} from "@crypto-rails/events";

import type { LedgerClient } from "../grpc/ledger.js";
import type { SigningClient, SignRequest } from "../grpc/signing.js";
import { isFailedPrecondition } from "../grpc/errors.js";
import type { GasOracleClient } from "../io/gasOracle.js";
import type { Broadcaster } from "../io/broadcaster.js";
import type { WithdrawalEventEmitter, EmitMeta } from "../io/publisher.js";
import type { Logger } from "../io/logger.js";
import type { AccountResolver } from "./accountResolver.js";
import type { TxBuilder, BuiltTx } from "./txBuilder.js";
import type { Clock } from "./clock.js";
import { isGreaterThan } from "./money.js";
import { nextAction, chooseTier } from "./withdrawalPlan.js";
import type { TierPolicy } from "./tierPolicy.js";
import {
  type SagaState,
  type SagaStore,
  type WithdrawalStatus,
  TERMINAL,
} from "./sagaState.js";
import {
  reserveKey,
  signKey,
  broadcastKey,
  withdrawalFailedKey,
} from "./idempotency.js";

type RequestedPayload = z.infer<typeof WithdrawalRequested>["payload"];
type ConfirmedPayload = z.infer<typeof WithdrawalConfirmed>["payload"];
type FailedPayload = z.infer<typeof WithdrawalFailed>["payload"];
type ApprovalPayload = z.infer<typeof SigningApprovalGranted>["payload"];

/** The valid `withdrawal.failed` reasons (mirrors the events schema enum). */
type FailureReason = FailedPayload["reason"];

export interface WithdrawalSagaDeps {
  ledger: LedgerClient;
  signing: SigningClient;
  gas: GasOracleClient;
  broadcaster: Broadcaster;
  txBuilder: TxBuilder;
  resolver: AccountResolver;
  store: SagaStore;
  emitter: WithdrawalEventEmitter;
  tierPolicy: TierPolicy;
  log: Logger;
  clock: Clock;
}

/**
 * The withdrawal saga (Flow 2) as an explicit, persisted state machine.
 *
 * RESTART-SAFETY & IDEMPOTENCY — the headline properties:
 *
 *  - State lives in the SagaStore (Redis in prod), not in memory. Every event
 *    handler loads the row, advances it ONE persisted step at a time, and the
 *    `status` field is the recovery point: after a crash we reload and resume.
 *
 *  - The forward driver is a loop over `nextAction(state)` (a pure function of the
 *    persisted state). It executes exactly one effect, persists, and re-reads — so
 *    a crash can only ever leave us cleanly between two committed steps.
 *
 *  - Every downstream command is idempotent on a deterministic key derived from
 *    the withdrawal id: Reserve/Sign on `withdrawal:<id>:reserve|sign`, Commit/
 *    Release on the reservation id. Kafka is at-least-once, so a duplicate
 *    `withdrawal.requested` re-enters `create()` (a no-op when the row exists) and
 *    re-drives from the current status — it never double-reserves or double-sends.
 *
 *  - Compensation: if a forward step fails AFTER we reserved funds (gas spike beyond
 *    the authorised max, a hard policy rejection, or a broadcast the node refuses),
 *    we ReleaseReservation to hand the held funds back, then emit `withdrawal.failed`.
 */
export class WithdrawalSaga {
  constructor(private readonly d: WithdrawalSagaDeps) {}

  // ---- event entrypoints --------------------------------------------------

  /** `withdrawal.requested` → create the saga (idempotently) and drive it forward. */
  async onRequested(payload: RequestedPayload, traceId: string): Promise<void> {
    const userAccountId = await this.d.resolver.resolveUserAccount(payload.userId, payload.asset);
    const thresholds = this.d.tierPolicy.thresholdsFor(payload.amount.asset, payload.amount.scale);
    const tier = chooseTier(payload.amount, thresholds);

    // create-if-absent: a redelivered request finds the existing row and the
    // forward driver simply resumes from wherever the saga already is.
    const initial: SagaState = {
      withdrawalId: payload.withdrawalId,
      userId: payload.userId,
      chain: payload.chain,
      family: this.familyOf(payload.chain),
      asset: payload.asset,
      toAddress: payload.toAddress,
      amount: payload.amount,
      maxNetworkFee: payload.maxNetworkFee,
      userAccountId,
      tier,
      traceId,
      status: "requested",
      revision: 0,
      updatedAt: this.d.clock.now().toISOString(),
    };
    await this.d.store.create(initial);
    await this.drive(payload.withdrawalId);
  }

  /** `signing.approval.granted` → unblock signing for a WARM/COLD withdrawal. */
  async onApprovalGranted(payload: ApprovalPayload): Promise<void> {
    let state = await this.d.store.load(payload.withdrawalId);
    if (!state) state = await this.d.store.findByApproval(payload.approvalId);
    if (!state) {
      this.d.log.warn("approval for unknown withdrawal", { approvalId: payload.approvalId });
      return;
    }
    // Idempotent: only an awaiting saga is unblocked; a duplicate (we already moved
    // on to signed/broadcast/terminal) is a no-op.
    if (state.status !== "awaiting_approval") return;

    state.approvalGranted = true;
    state.status = "reserved"; // re-enter the sign step, now authorised
    await this.persist(state);
    await this.drive(state.withdrawalId);
  }

  /** `withdrawal.confirmed` → commit the reservation (terminal success). */
  async onConfirmed(payload: ConfirmedPayload): Promise<void> {
    const state = await this.d.store.load(payload.withdrawalId);
    if (!state) {
      this.d.log.warn("confirmed for unknown withdrawal", { withdrawalId: payload.withdrawalId });
      return;
    }
    if (state.status === "confirmed") return; // idempotent replay
    if (!state.reservationId) {
      this.d.log.error("confirmed before reserve — out of order", { withdrawalId: payload.withdrawalId });
      return;
    }

    // Commit is idempotent ledger-side on the reservation; the ledger refunds any
    // reserved-but-unspent fee to the user.
    await this.d.ledger.commitReservation({
      reservationId: state.reservationId,
      actualNetworkFee: payload.actualNetworkFee,
      settlementReference: payload.txHash,
    });
    state.status = "confirmed";
    state.txHash = payload.txHash;
    await this.persist(state);
    this.d.log.info("withdrawal committed", { withdrawalId: state.withdrawalId, txHash: payload.txHash });
  }

  /** `withdrawal.failed` (from chain-indexer: dropped/replaced/reverted) → release. */
  async onFailed(payload: FailedPayload): Promise<void> {
    const state = await this.d.store.load(payload.withdrawalId);
    if (!state) {
      this.d.log.warn("failure for unknown withdrawal", { withdrawalId: payload.withdrawalId });
      return;
    }
    if (TERMINAL.has(state.status)) return; // already settled either way

    // The fact already exists on the bus (the indexer emitted it), so we release
    // the hold but do NOT re-emit `withdrawal.failed`.
    await this.releaseAndFinalise(state, payload.reason, payload.detail, /* emit */ false);
  }

  // ---- forward driver -----------------------------------------------------

  /**
   * Drive the saga forward from its persisted status until it parks (waiting on an
   * external event) or terminates. One effect per iteration, persisted before the
   * next read, so any crash leaves a consistent, resumable state.
   */
  private async drive(withdrawalId: string): Promise<void> {
    for (;;) {
      const state = await this.d.store.load(withdrawalId);
      if (!state) return;

      const action = nextAction(state);
      switch (action.kind) {
        case "reserve":
          await this.doReserve(state);
          break;
        case "sign":
          if (await this.doSign(state)) return; // parked (awaiting approval) or terminal
          break;
        case "broadcast":
          await this.doBroadcast(state);
          break;
        case "await_approval":
        case "await_confirmation":
        case "terminal":
          return; // nothing to do until the next event arrives
      }
    }
  }

  private async doReserve(state: SagaState): Promise<void> {
    const res = await this.d.ledger.reserve({
      idempotencyKey: reserveKey(state.withdrawalId), // ledger dedupes a replay onto the same hold
      userAccountId: state.userAccountId,
      amount: state.amount,
      maxNetworkFee: state.maxNetworkFee,
    });
    state.reservationId = res.reservationId;
    state.status = "reserved";
    await this.persist(state);
  }

  /**
   * Estimate the fee (once), then either queue an approval (WARM/COLD) or obtain a
   * signature (HOT, or an approved WARM/COLD). Returns true when the saga has
   * parked or terminated and the driver should stop.
   */
  private async doSign(state: SagaState): Promise<boolean> {
    // 1. Quote the real network fee once and fence it against the user's ceiling.
    let fee = state.estimatedFee;
    if (!fee) {
      const quote = await this.d.gas.estimateNetworkFee({
        chain: state.chain,
        family: state.family,
        asset: state.maxNetworkFee.asset,
        scale: state.maxNetworkFee.scale,
        amount: state.amount,
        toAddress: state.toAddress,
        // Native-transfer gas; the TxBuilder refines this per-asset (e.g. ERC-20).
        gasLimit: 21000,
      });
      if (isGreaterThan(quote.fee, state.maxNetworkFee)) {
        // Gas spiked past what the user pre-authorised — refuse and unwind.
        await this.releaseAndFinalise(
          state,
          "policy_rejected",
          `estimated fee ${quote.fee.units} exceeds maxNetworkFee ${state.maxNetworkFee.units} (gas spike)`,
          true,
        );
        return true;
      }
      fee = quote.fee;
      state.estimatedFee = fee;
      await this.persist(state);
    }

    // 2. Build the exact unsigned bytes (deterministic, so safe to rebuild on retry).
    const built = await this.d.txBuilder.build({
      chain: state.chain,
      family: state.family,
      toAddress: state.toAddress,
      amount: state.amount,
      fee,
    });
    const signReq = this.signRequest(state, built);

    // 3. WARM/COLD that isn't approved yet: queue and park until the Kafka grant.
    if (state.tier !== "hot" && !state.approvalGranted) {
      const ref = await this.d.signing.requestApproval(signReq);
      state.approvalId = ref.approvalId;
      state.status = "awaiting_approval";
      await this.persist(state);
      return true;
    }

    // 4. Synchronous sign. HOT succeeds within policy; an approved WARM/COLD too.
    let signedTxHex: string;
    try {
      const resp = await this.d.signing.sign(signReq);
      signedTxHex = this.d.txBuilder.assemble(built, resp.signatures);
      if (!state.approvalId) state.approvalId = resp.approvalId;
    } catch (err) {
      if (isFailedPrecondition(err)) {
        // Policy escalated a HOT request to human approval mid-flight: park on it.
        const approvalId =
          err.details["approval_id"] ?? (await this.d.signing.requestApproval(signReq)).approvalId;
        state.approvalId = approvalId;
        state.status = "awaiting_approval";
        await this.persist(state);
        return true;
      }
      // Hard policy rejection (allowlist, cap, risk) — unwind the reservation.
      await this.releaseAndFinalise(state, "policy_rejected", `sign rejected: ${String(err)}`, true);
      return true;
    }

    state.signedTxHex = signedTxHex;
    state.status = "signed";
    await this.persist(state);
    return false; // keep driving → broadcast
  }

  private async doBroadcast(state: SagaState): Promise<void> {
    if (!state.signedTxHex) throw new Error("invariant: broadcast without a signed tx");

    let txHash: string;
    let nonceOrSequence: number;
    try {
      const result = await this.d.broadcaster.broadcast(state.chain, state.signedTxHex);
      txHash = result.txHash;
      nonceOrSequence = result.nonceOrSequence;
    } catch (err) {
      // The node refused the tx BEFORE it reached the chain, so there is nothing
      // the indexer will ever confirm — self-compensate and release the hold.
      await this.releaseAndFinalise(state, "dropped", `broadcast rejected: ${String(err)}`, true);
      return;
    }

    // Persist the new status BEFORE emitting, so a crash can never cause a second
    // broadcast. The emit is idempotent (keyed) and the chain-indexer tracks the
    // tx independently, so a missed emit only delays a notification, never value.
    state.txHash = txHash;
    state.status = "broadcast";
    await this.persist(state);

    await this.d.emitter.withdrawalBroadcast(
      {
        withdrawalId: state.withdrawalId,
        userId: state.userId,
        chain: state.chain,
        asset: state.asset,
        toAddress: state.toAddress,
        amount: state.amount,
        txHash,
        nonceOrSequence,
      },
      this.meta(broadcastKey(state.withdrawalId), state.traceId),
    );
    this.d.log.info("withdrawal broadcast", { withdrawalId: state.withdrawalId, txHash });
  }

  // ---- compensation -------------------------------------------------------

  /**
   * Release the ledger reservation (if any) and move to a terminal failure state.
   * `emit` is false when we are reacting to a `withdrawal.failed` fact that already
   * exists on the bus, true when WE are the origin of the failure (gas spike,
   * policy rejection, broadcast refusal).
   */
  private async releaseAndFinalise(
    state: SagaState,
    reason: FailureReason,
    detail: string,
    emit: boolean,
  ): Promise<void> {
    let finalStatus: WithdrawalStatus = "failed";
    if (state.reservationId) {
      // Release is idempotent ledger-side on `<reservationId>:release`.
      await this.d.ledger.releaseReservation({
        reservationId: state.reservationId,
        reason: `${reason}: ${detail}`,
      });
      finalStatus = "released";
    }
    state.status = finalStatus;
    state.failureReason = `${reason}: ${detail}`;
    await this.persist(state);

    if (emit) {
      await this.d.emitter.withdrawalFailed(
        {
          withdrawalId: state.withdrawalId,
          userId: state.userId,
          chain: state.chain,
          asset: state.asset,
          toAddress: state.toAddress,
          amount: state.amount,
          reason,
          detail,
        },
        this.meta(withdrawalFailedKey(state.withdrawalId), state.traceId),
      );
    }
    this.d.log.warn("withdrawal failed", { withdrawalId: state.withdrawalId, reason, detail });
  }

  // ---- helpers ------------------------------------------------------------

  private signRequest(state: SagaState, built: BuiltTx): SignRequest {
    return {
      idempotencyKey: signKey(state.withdrawalId),
      tier: state.tier,
      family: state.family,
      chain: state.chain,
      fromAddress: built.fromAddress,
      toAddress: state.toAddress,
      amountMinor: state.amount.units,
      asset: state.asset,
      maxFeeMinor: state.maxNetworkFee.units,
      sighashes: built.sighashes,
      unsignedTx: built.unsignedTx,
      context: { user_id: state.userId, trace_id: state.traceId, tier: state.tier },
    };
  }

  private async persist(state: SagaState): Promise<void> {
    state.revision += 1;
    state.updatedAt = this.d.clock.now().toISOString();
    await this.d.store.save(state);
  }

  private meta(idempotencyKey: string, traceId: string): EmitMeta {
    return { idempotencyKey, traceId, occurredAt: this.d.clock.now().toISOString() };
  }

  /** EVM vs UTXO from the chain name; in prod this is wallet/config-driven. */
  private familyOf(chain: string): "evm" | "utxo" {
    return chain === "bitcoin" || chain === "litecoin" ? "utxo" : "evm";
  }
}
