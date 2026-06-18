import type { GetPolicyRequest, Policy, KeyTier } from "../grpc/signing.js";

/**
 * Resolves the active `Policy` for an (asset, tier) pair. Policy is DATA, not code
 * (proto comment + ADR-0011): the active set is an immutable, signed artifact that
 * risk can re-issue without redeploying the signer. This provider is the read API
 * the proto `GetPolicy` RPC and the policy engine both go through.
 */
export interface PolicyProvider {
  get(req: GetPolicyRequest): Policy;
}

export type PolicyKey = `${string}:${KeyTier}`;

function k(asset: string, tier: KeyTier): PolicyKey {
  return `${asset}:${tier}`;
}

export class StaticPolicyProvider implements PolicyProvider {
  constructor(
    private readonly byAssetTier: Record<PolicyKey, Policy>,
    /** Fallback when an (asset, tier) pair has no explicit policy. */
    private readonly fallback: (asset: string, tier: KeyTier) => Policy,
  ) {}

  get(req: GetPolicyRequest): Policy {
    return this.byAssetTier[k(req.asset, req.tier)] ?? this.fallback(req.asset, req.tier);
  }
}

/**
 * A conservative default policy for an unconfigured (asset, tier): tiny per-tx and
 * daily caps, allowlist OFF (user self-withdrawals), and quorum required for
 * warm/cold. Fails toward "ask a human / cap low", never toward "allow freely".
 */
export function defaultPolicy(asset: string, tier: KeyTier): Policy {
  const requiredApprovals = tier === "hot" ? 0 : tier === "warm" ? 2 : 3;
  return {
    asset,
    tier,
    maxPerTxMinor: tier === "hot" ? "1000000000000000000" : "1000000000000000000000000", // 1 vs 1e6 units(1e18 scale)
    maxDailyMinor: tier === "hot" ? "5000000000000000000" : "5000000000000000000000000",
    requiredApprovals,
    destinationAllowlist: [],
    requireAllowlist: false,
  };
}
