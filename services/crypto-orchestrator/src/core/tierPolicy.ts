import type { Money } from "./money.js";
import type { TierThresholds } from "./withdrawalPlan.js";

/**
 * Resolves the custody-tier thresholds for a given asset. Thresholds are per-asset
 * (1 BTC and 1 ETH are wildly different risk), so the saga asks the policy for the
 * thresholds matching the withdrawal's asset+scale and then applies the pure
 * `chooseTier`. Policy is DATA — injected, tunable by risk without a redeploy.
 */
export interface TierPolicy {
  thresholdsFor(asset: string, scale: number): TierThresholds;
}

export interface AssetTierConfig {
  /** Minor-unit string at/above which HOT escalates to WARM. */
  warmAtOrAbove: string;
  /** Minor-unit string at/above which WARM escalates to COLD. */
  coldAtOrAbove: string;
}

/**
 * A static, configured policy. An asset with no configured thresholds defaults to
 * "everything is HOT" (astronomically high bounds) — fail safe toward the lowest
 * blast-radius tier rather than silently treating an unknown asset as cold.
 */
export class StaticTierPolicy implements TierPolicy {
  constructor(private readonly byAsset: Record<string, AssetTierConfig>) {}

  thresholdsFor(asset: string, scale: number): TierThresholds {
    const cfg = this.byAsset[asset];
    const m = (units: string): Money => ({ asset, units, scale });
    if (!cfg) {
      const huge = "9".repeat(40); // larger than any realistic supply in minor units
      return { warmAtOrAbove: m(huge), coldAtOrAbove: m(huge) };
    }
    return { warmAtOrAbove: m(cfg.warmAtOrAbove), coldAtOrAbove: m(cfg.coldAtOrAbove) };
  }
}
