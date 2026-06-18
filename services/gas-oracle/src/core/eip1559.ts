/**
 * EIP-1559 fee estimation.
 *
 * THE MATH (why these formulas):
 *  - Post-1559, every block carries a protocol-set `baseFeePerGas` that is BURNED.
 *    It moves deterministically: each block it adjusts by up to ±12.5% depending on
 *    whether the parent block was above or below the 50% gas target. Crucially, the
 *    base fee of the NEXT block is already known (it is a function of the latest
 *    block), so `eth_feeHistory` returns it as the last element of `baseFeePerGas`.
 *  - The `maxPriorityFeePerGas` (the "tip") is what actually goes to the validator
 *    and is what prioritises your transaction. We estimate it from the distribution
 *    of recent tips at a percentile: a low percentile = cheap & slow, a high
 *    percentile = pay up to get included fast.
 *  - You submit `maxFeePerGas` (a ceiling) and `maxPriorityFeePerGas`. You pay
 *    `baseFee + min(tip, maxFee - baseFee)` and are refunded the rest, so the
 *    `maxFee` must include HEADROOM above the current base fee to survive the few
 *    blocks until inclusion. Each block can raise the base fee 12.5%, so to be safe
 *    for `includeBlocks` blocks we multiply the base by (1.125)^includeBlocks.
 *
 * THE GAS-SPIKE GUARD: a single anomalous block can briefly send the base fee far
 * above its recent trend. Quoting headroom off that spike would massively overcharge.
 * So we CAP the base-fee component at `median(recent base fees) × surgeCapMultiplier`
 * before adding headroom — the quote tracks the trend, not a transient outlier.
 *
 * All arithmetic is bigint (wei overflows float64).
 */

export interface FeeSampleWindow {
  /** Recent base fees in wei; the LAST element is the next block's known base fee. */
  baseFees: bigint[];
  /** Priority-fee (tip) samples per tier, e.g. from feeHistory reward percentiles. */
  tips: { slow: bigint[]; normal: bigint[]; fast: bigint[] };
}

export interface Eip1559Options {
  /** Headroom: number of 12.5% base-fee rises the maxFee should survive. */
  includeBlocks: number;
  /** Cap the base-fee component at median(base) × this (spike guard). */
  surgeCapMultiplier: number;
  /** Floor for the tip so a low-percentile estimate still gets mined (wei). */
  minPriorityFee: bigint;
}

export interface TierEstimate {
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
}

export interface Eip1559Estimate {
  /** The (capped) base fee component used, for transparency. */
  baseFeePerGas: string;
  slow: TierEstimate;
  normal: TierEstimate;
  fast: TierEstimate;
}

export const DEFAULT_EIP1559_OPTIONS: Eip1559Options = {
  includeBlocks: 6, // ~6 blocks of 12.5% rise ≈ 2x headroom
  surgeCapMultiplier: 3, // tolerate up to 3x the recent median before capping
  minPriorityFee: 1_000_000_000n, // 1 gwei floor
};

/** The p-th percentile (0..100) of a bigint sample, by nearest-rank on a sorted copy. */
export function percentile(samples: readonly bigint[], p: number): bigint {
  if (samples.length === 0) return 0n;
  const sorted = [...samples].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const clamped = Math.min(100, Math.max(0, p));
  // nearest-rank: rank = ceil(p/100 * N), 1-indexed
  const rank = Math.max(1, Math.ceil((clamped / 100) * sorted.length));
  return sorted[rank - 1] as bigint;
}

export const median = (samples: readonly bigint[]): bigint => percentile(samples, 50);

/** Apply `includeBlocks` rounds of the max +12.5% base-fee increase, in bigint. */
export function addBaseFeeHeadroom(base: bigint, includeBlocks: number): bigint {
  let acc = base;
  for (let i = 0; i < includeBlocks; i++) {
    acc = (acc * 1125n) / 1000n; // ×1.125 per block
  }
  return acc;
}

export function estimateEip1559(window: FeeSampleWindow, options: Eip1559Options = DEFAULT_EIP1559_OPTIONS): Eip1559Estimate {
  if (window.baseFees.length === 0) {
    throw new Error("estimateEip1559: empty base-fee window");
  }
  const pendingBase = window.baseFees[window.baseFees.length - 1] as bigint;

  // Spike guard: cap the base component at median × surgeCapMultiplier.
  const cap = median(window.baseFees) * BigInt(options.surgeCapMultiplier);
  const effectiveBase = cap > 0n && pendingBase > cap ? cap : pendingBase;

  // Headroom above the (capped) base so the maxFee survives a few rising blocks.
  const baseWithHeadroom = addBaseFeeHeadroom(effectiveBase, options.includeBlocks);

  const tierOf = (tips: bigint[]): TierEstimate => {
    // Median of the per-block tips at this percentile = a robust central tip.
    const tip = max(median(tips), options.minPriorityFee);
    return {
      maxPriorityFeePerGas: tip.toString(),
      maxFeePerGas: (baseWithHeadroom + tip).toString(), // ceiling = base headroom + tip
    };
  };

  return {
    baseFeePerGas: effectiveBase.toString(),
    slow: tierOf(window.tips.slow),
    normal: tierOf(window.tips.normal),
    fast: tierOf(window.tips.fast),
  };
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
