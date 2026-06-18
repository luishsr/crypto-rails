import type { Policy, SignRequest, KeyTier } from "../grpc/signing.js";
import { tierRank } from "../grpc/signing.js";
import type { RejectionReason } from "./errors.js";
import { parseMinor } from "./tier.js";
import { checkFatFinger, type FatFingerConfig } from "./fatFinger.js";

/**
 * The policy engine — POLICY IS DATA. Every control here is parameterised by the
 * proto `Policy` (a signed, immutable artifact) so risk can tune limits without a
 * redeploy and without code review of the signer. This function is PURE: it takes
 * the request, the active policy, and a few already-fetched facts (history,
 * current daily total) and returns a decision. The STATEFUL guards that must touch
 * Redis atomically — daily-velocity reservation, idempotency, kill-switch, nonce
 * reuse — live in the service so this stays trivially testable.
 *
 * Decision outcomes:
 *   - reject            → a hard NO with a precise machine-readable reason.
 *   - approval_required → policy/tier demands a human quorum (dual-control).
 *   - allow             → eligible for automated HOT signing right now.
 */
export type PolicyDecision =
  | { decision: "reject"; reason: RejectionReason; detail: string }
  | { decision: "approval_required"; requiredApprovals: number }
  | { decision: "allow" };

export interface PolicyInputs {
  req: SignRequest;
  policy: Policy;
  /** The tier the signer will actually sign under (>= the requested tier). */
  effectiveTier: KeyTier;
  /** The user's recent withdrawal amounts (minor-unit strings) for the outlier check. */
  history: readonly string[];
  /** Already-reserved daily total for (user, asset) BEFORE this tx, minor units. */
  dailyTotalBefore: string;
  /** Platform hard ceiling on network fee for this asset (gas-spike guard), minor units. */
  gasCeilingMinor: string;
}

export function evaluatePolicy(inputs: PolicyInputs, fatFinger: FatFingerConfig): PolicyDecision {
  const { req, policy, effectiveTier, history, dailyTotalBefore, gasCeilingMinor } = inputs;
  const amount = parseMinor(req.amountMinor);

  if (amount <= 0n) {
    return { decision: "reject", reason: "MALFORMED_REQUEST", detail: "amount must be positive" };
  }

  // 1) Gas-spike guard — the network fee authorised for this tx (`maxFeeMinor`,
  //    pre-committed by the caller) must not exceed the platform's per-asset fee
  //    CEILING. Defends against signing a transaction whose fee was estimated
  //    during a gas spike, fat-fingered, or tampered with downstream — a tx that
  //    burns more in fees than intended is its own kind of loss of custodied value.
  const maxFee = parseMinor(req.maxFeeMinor);
  if (maxFee < 0n) {
    return { decision: "reject", reason: "MALFORMED_REQUEST", detail: "maxFeeMinor must be non-negative" };
  }
  const gasCeiling = parseMinor(gasCeilingMinor);
  if (maxFee > gasCeiling) {
    return {
      decision: "reject",
      reason: "GAS_SPIKE",
      detail: `max fee ${maxFee} exceeds platform ceiling ${gasCeiling} for ${req.asset}`,
    };
  }

  // 2) Per-tx cap.
  const perTxCap = parseMinor(policy.maxPerTxMinor);
  if (amount > perTxCap) {
    return {
      decision: "reject",
      reason: "PER_TX_CAP_EXCEEDED",
      detail: `amount ${amount} exceeds per-tx cap ${perTxCap} for ${req.asset}/${effectiveTier}`,
    };
  }

  // 3) Daily velocity (projected). The AUTHORITATIVE check is the atomic Redis
  //    reservation in the service; this is the fast pre-check so a doomed request
  //    is rejected before we ever open an approval or run a ceremony.
  const dailyCap = parseMinor(policy.maxDailyMinor);
  if (parseMinor(dailyTotalBefore) + amount > dailyCap) {
    return {
      decision: "reject",
      reason: "DAILY_VELOCITY_EXCEEDED",
      detail: `daily total ${dailyTotalBefore} + ${amount} exceeds cap ${dailyCap} for ${req.asset}/${effectiveTier}`,
    };
  }

  // 4) Destination allowlist. For treasury/cold movements `require_allowlist` is
  //    true and the destination MUST be on the list (defends against a swapped
  //    payout address). For user self-withdrawals the list is typically empty/off.
  if (policy.requireAllowlist) {
    const allowed = policy.destinationAllowlist.some(
      (addr) => addr.toLowerCase() === req.toAddress.toLowerCase(),
    );
    if (!allowed) {
      return {
        decision: "reject",
        reason: "DESTINATION_NOT_ALLOWLISTED",
        detail: `destination ${req.toAddress} is not on the allowlist for ${req.asset}/${effectiveTier}`,
      };
    }
  }

  // 5) Fat-finger guard (absurd bound + statistical outlier).
  const ff = checkFatFinger(req.amountMinor, history, fatFinger);
  if (!ff.ok) return { decision: "reject", reason: ff.reason, detail: ff.detail };

  // 6) Dual-control. WARM/COLD always need a quorum; HOT needs one only if the
  //    policy explicitly demands >=2 approvals (e.g. a sensitive asset kept HOT).
  const needsQuorum = tierRank(effectiveTier) >= tierRank("warm") || policy.requiredApprovals >= 2;
  if (needsQuorum) {
    // Cold ceremonies want at least 2; never let a misconfigured 0/1 silently
    // auto-approve a warm/cold request.
    const requiredApprovals = Math.max(policy.requiredApprovals, 2);
    return { decision: "approval_required", requiredApprovals };
  }

  return { decision: "allow" };
}
