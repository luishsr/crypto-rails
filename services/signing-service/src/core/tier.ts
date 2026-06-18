import type { KeyTier } from "../grpc/signing.js";
import { tierRank } from "../grpc/signing.js";

/**
 * Tier routing — the FIRST control: decide which custody tier a transaction is
 * even eligible for, purely from (amount, asset). Thresholds are per-asset because
 * 1 BTC and 1 ETH carry wildly different value; they are DATA so risk can retune
 * them without a redeploy (proto Policy is itself a signed artifact, ADR-0011).
 *
 *   amount <  warmAtOrAbove                 → HOT  (online MPC, fully automated)
 *   warmAtOrAbove <= amount < coldAtOrAbove → WARM (online MPC + approver quorum)
 *   amount >= coldAtOrAbove                 → COLD (air-gapped HSM ceremony)
 *
 * Security property: the caller proposes a tier, but the signer INDEPENDENTLY
 * recomputes the REQUIRED tier and refuses any attempt to route a large transfer
 * through a lower-blast-radius key. Orchestration cannot downgrade custody.
 */
export interface AssetTierThresholds {
  /** Minor-unit string at/above which HOT escalates to WARM. */
  warmAtOrAbove: string;
  /** Minor-unit string at/above which WARM escalates to COLD. */
  coldAtOrAbove: string;
}

export type TierConfig = Record<string, AssetTierThresholds>;

/** Compute the minimum tier the (amount, asset) pair is allowed to use. */
export function routeRequiredTier(amountMinor: string, asset: string, config: TierConfig): KeyTier {
  const t = config[asset];
  // Unknown asset → default everything to HOT's caps but let the per-tx/daily caps
  // and fat-finger guard catch abuse. We do NOT silently treat unknown assets as
  // COLD (that would wedge withdrawals); we fail toward the smallest blast radius
  // and rely on the downstream caps. Operators must onboard assets explicitly.
  if (!t) return "hot";
  const amount = parseMinor(amountMinor);
  if (amount >= parseMinor(t.coldAtOrAbove)) return "cold";
  if (amount >= parseMinor(t.warmAtOrAbove)) return "warm";
  return "hot";
}

/**
 * Enforce that the requested tier is at least the required tier. Returns the
 * EFFECTIVE tier to sign under (the stricter of the two). Throwing is handled by
 * the caller so it can attach the right gRPC status.
 */
export function reconcileTier(requested: KeyTier, required: KeyTier): { ok: boolean; effective: KeyTier } {
  if (tierRank(requested) < tierRank(required)) return { ok: false, effective: required };
  return { ok: true, effective: requested };
}

/** Parse a signed/unsigned decimal minor-unit string to bigint, validating shape. */
export function parseMinor(s: string): bigint {
  if (!/^-?\d+$/.test(s)) throw new Error(`malformed minor-unit amount: ${JSON.stringify(s)}`);
  return BigInt(s);
}
