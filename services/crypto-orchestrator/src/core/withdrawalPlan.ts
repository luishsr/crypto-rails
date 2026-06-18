import type { SagaState } from "./sagaState.js";
import type { KeyTier } from "../grpc/signing.js";
import { compare, type Money } from "./money.js";

/**
 * The next forward step implied by the persisted status. This is the PURE heart
 * of the saga: given only the stored state, it says what to do next, with no I/O
 * and no clock. The coordinator runs it in a loop, executing one effect and
 * persisting, until it reaches a waiting state (`await_*`) or a terminal one.
 *
 * Because the decision is a pure function of persisted state, recovery is trivial:
 * after a crash we reload the row and call this again — it always points at the
 * correct next step, and every step is idempotent, so re-running a half-done step
 * is harmless.
 */
export type SagaAction =
  | { kind: "reserve" }
  | { kind: "sign" } // estimate fee (once) then request a signature
  | { kind: "await_approval" } // WARM/COLD: parked until signing.approval.granted
  | { kind: "broadcast" }
  | { kind: "await_confirmation" } // parked until withdrawal.confirmed / .failed
  | { kind: "terminal" };

export function nextAction(state: SagaState): SagaAction {
  switch (state.status) {
    case "requested":
      return { kind: "reserve" };
    case "reserved":
      return { kind: "sign" };
    case "awaiting_approval":
      // Approval may already have arrived (event raced ahead of us); only the
      // coordinator flips `approvalGranted`, and when it does it resets status to
      // `reserved`, so here we are genuinely still waiting.
      return state.approvalGranted ? { kind: "sign" } : { kind: "await_approval" };
    case "signed":
      return { kind: "broadcast" };
    case "broadcast":
      return { kind: "await_confirmation" };
    case "confirmed":
    case "released":
    case "failed":
      return { kind: "terminal" };
  }
}

/**
 * Custody tier from the withdrawal amount (overview.md / signing.proto): small
 * amounts go HOT (online MPC, automated policy), larger ones WARM (online MPC +
 * approver quorum), the largest COLD (air-gapped HSM ceremony). The thresholds
 * are policy DATA, injected, never hard-coded, so risk can tune them without a
 * redeploy. Ties go to the *more* secure tier (>= boundary escalates).
 */
export interface TierThresholds {
  /** At or above this amount, escalate HOT → WARM. */
  warmAtOrAbove: Money;
  /** At or above this amount, escalate WARM → COLD. */
  coldAtOrAbove: Money;
}

export function chooseTier(amount: Money, t: TierThresholds): KeyTier {
  if (compare(amount, t.coldAtOrAbove) >= 0) return "cold";
  if (compare(amount, t.warmAtOrAbove) >= 0) return "warm";
  return "hot";
}
