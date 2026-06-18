import { describe, it, expect } from "vitest";
import { routeRequiredTier, reconcileTier, type TierConfig } from "../src/core/tier.js";
import { makeHarness, signReq, ETH } from "./harness.js";
import { SigningError } from "../src/core/errors.js";

const cfg: TierConfig = {
  ETH: { warmAtOrAbove: ETH(1), coldAtOrAbove: ETH(25) },
};

describe("tier routing (pure)", () => {
  it("routes by amount: <1 ETH hot, [1,25) warm, >=25 cold", () => {
    expect(routeRequiredTier(ETH(0), "ETH", cfg)).toBe("hot");
    expect(routeRequiredTier("999999999999999999", "ETH", cfg)).toBe("hot");
    expect(routeRequiredTier(ETH(1), "ETH", cfg)).toBe("warm");
    expect(routeRequiredTier(ETH(24), "ETH", cfg)).toBe("warm");
    expect(routeRequiredTier(ETH(25), "ETH", cfg)).toBe("cold");
    expect(routeRequiredTier(ETH(1000), "ETH", cfg)).toBe("cold");
  });

  it("defaults an unconfigured asset to HOT (smallest blast radius + downstream caps)", () => {
    expect(routeRequiredTier(ETH(9999), "DOGE", cfg)).toBe("hot");
  });

  it("reconcileTier refuses a downgrade but permits an upgrade", () => {
    expect(reconcileTier("hot", "cold").ok).toBe(false); // can't route a cold-amount through hot
    expect(reconcileTier("cold", "hot")).toEqual({ ok: true, effective: "cold" }); // upgrade ok
    expect(reconcileTier("warm", "warm")).toEqual({ ok: true, effective: "warm" });
  });
});

describe("tier routing (enforced by the service)", () => {
  it("rejects an attempt to sign a cold-sized amount under the hot key", async () => {
    const { service } = makeHarness({ tierConfig: cfg });
    let reason = "";
    try {
      await service.sign(signReq({ tier: "hot", amountMinor: ETH(50) }));
    } catch (err) {
      reason = err instanceof SigningError ? err.reason : "OTHER";
    }
    expect(reason).toBe("TIER_DOWNGRADE");
  });
});
