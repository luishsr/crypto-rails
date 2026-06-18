import { describe, it, expect } from "vitest";
import {
  estimateEip1559,
  percentile,
  median,
  addBaseFeeHeadroom,
  type FeeSampleWindow,
  type Eip1559Options,
} from "../src/core/eip1559.js";

const gwei = (n: number): bigint => BigInt(n) * 1_000_000_000n;

describe("percentile / median", () => {
  it("computes nearest-rank percentiles on a bigint sample", () => {
    const s = [gwei(1), gwei(2), gwei(3), gwei(4), gwei(5)];
    expect(percentile(s, 50)).toBe(gwei(3)); // median
    expect(percentile(s, 90)).toBe(gwei(5)); // top
    expect(percentile(s, 10)).toBe(gwei(1)); // bottom
    expect(median(s)).toBe(gwei(3));
  });

  it("is order-independent", () => {
    expect(median([gwei(5), gwei(1), gwei(3), gwei(2), gwei(4)])).toBe(gwei(3));
  });
});

describe("addBaseFeeHeadroom — survives N blocks of +12.5%", () => {
  it("applies 1.125x per block", () => {
    // 100 gwei × 1.125 = 112.5 → 112 (integer); ×1.125 again ≈ 126.
    expect(addBaseFeeHeadroom(gwei(100), 1)).toBe((gwei(100) * 1125n) / 1000n);
    expect(addBaseFeeHeadroom(gwei(100), 0)).toBe(gwei(100));
  });
});

describe("estimateEip1559 — tiers", () => {
  const opts: Eip1559Options = { includeBlocks: 2, surgeCapMultiplier: 3, minPriorityFee: gwei(1) };

  const window: FeeSampleWindow = {
    baseFees: [gwei(100), gwei(100), gwei(100), gwei(100)], // stable base, next = 100
    tips: {
      slow: [gwei(1), gwei(1), gwei(1)],
      normal: [gwei(2), gwei(2), gwei(2)],
      fast: [gwei(5), gwei(5), gwei(5)],
    },
  };

  it("fast pays a higher tip than normal than slow", () => {
    const est = estimateEip1559(window, opts);
    expect(BigInt(est.fast.maxPriorityFeePerGas)).toBeGreaterThan(BigInt(est.normal.maxPriorityFeePerGas));
    expect(BigInt(est.normal.maxPriorityFeePerGas)).toBeGreaterThan(BigInt(est.slow.maxPriorityFeePerGas));
  });

  it("maxFee = base(headroom) + tip for each tier", () => {
    const est = estimateEip1559(window, opts);
    const headroomBase = addBaseFeeHeadroom(gwei(100), 2); // base stable so no cap
    expect(est.baseFeePerGas).toBe(gwei(100).toString());
    expect(est.normal.maxFeePerGas).toBe((headroomBase + gwei(2)).toString());
    expect(est.fast.maxFeePerGas).toBe((headroomBase + gwei(5)).toString());
  });

  it("enforces the minimum priority fee floor", () => {
    const lowTips: FeeSampleWindow = {
      baseFees: [gwei(50)],
      tips: { slow: [1n], normal: [1n], fast: [1n] }, // 1 wei tips
    };
    const est = estimateEip1559(lowTips, opts);
    expect(est.slow.maxPriorityFeePerGas).toBe(gwei(1).toString()); // floored to 1 gwei
  });

  it("gas-spike guard caps the base-fee component at median × multiplier", () => {
    const spiked: FeeSampleWindow = {
      // median base ≈ 100 gwei, but the latest (pending) block spiked to 1000 gwei.
      baseFees: [gwei(100), gwei(100), gwei(100), gwei(1000)],
      tips: { slow: [gwei(1)], normal: [gwei(2)], fast: [gwei(5)] },
    };
    const est = estimateEip1559(spiked, opts);
    // Capped at median(100) × surgeCapMultiplier(3) = 300 gwei, NOT the 1000 spike.
    expect(est.baseFeePerGas).toBe(gwei(300).toString());
  });
});
