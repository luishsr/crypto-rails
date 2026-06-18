import { parseMinor } from "./tier.js";

/**
 * The fat-finger guard — defends against OPERATOR/USER ERROR and a class of UI/
 * integration bugs where an amount is off by orders of magnitude (e.g. forgetting
 * to scale by decimals, sending 1_000000000000000000 "ETH" instead of 1). It is
 * NOT an anti-fraud control; it is a sanity fence, and it is deliberately
 * conservative so it never blocks legitimate-looking activity.
 *
 * Two independent checks:
 *  1. Absurd absolute bound — a hard per-asset ceiling no single tx should ever
 *     exceed regardless of history (catches the "extra 18 zeros" bug instantly).
 *  2. Statistical outlier — amount is wildly larger than the user's own recent
 *     history. We use a ROBUST estimator (median × multiplier) rather than mean,
 *     so one previous large-but-legitimate tx doesn't poison the baseline, and we
 *     gate it behind a minimum sample count and an absolute floor so brand-new or
 *     tiny-history users are never tripped by it.
 */
export interface FatFingerConfig {
  /** Hard ceiling per tx for this asset, in minor units (string). */
  absoluteMaxMinor: string;
  /** Outlier if amount > median(history) × this multiplier. */
  outlierMultiplier: bigint;
  /** Don't run the outlier check until we have at least this many samples. */
  minSamplesForOutlier: number;
  /** Below this amount the outlier check is skipped (small sums are never fat-finger). */
  outlierFloorMinor: string;
}

export type FatFingerResult =
  | { ok: true }
  | { ok: false; reason: "FAT_FINGER_ABSURD_BOUND" | "FAT_FINGER_OUTLIER"; detail: string };

export function checkFatFinger(
  amountMinor: string,
  history: readonly string[],
  cfg: FatFingerConfig,
): FatFingerResult {
  const amount = parseMinor(amountMinor);

  const absoluteMax = parseMinor(cfg.absoluteMaxMinor);
  if (amount > absoluteMax) {
    return {
      ok: false,
      reason: "FAT_FINGER_ABSURD_BOUND",
      detail: `amount ${amount} exceeds absolute per-tx sanity bound ${absoluteMax}`,
    };
  }

  const floor = parseMinor(cfg.outlierFloorMinor);
  if (amount <= floor) return { ok: true };
  if (history.length < cfg.minSamplesForOutlier) return { ok: true };

  const med = median(history.map(parseMinor));
  if (med <= 0n) return { ok: true }; // no meaningful baseline
  const threshold = med * cfg.outlierMultiplier;
  if (amount > threshold) {
    return {
      ok: false,
      reason: "FAT_FINGER_OUTLIER",
      detail: `amount ${amount} is >${cfg.outlierMultiplier}× the user's median ${med} (threshold ${threshold})`,
    };
  }
  return { ok: true };
}

/** Median of a bigint sample (lower-median for even counts). Pure, allocation-light. */
export function median(values: bigint[]): bigint {
  if (values.length === 0) return 0n;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor((sorted.length - 1) / 2);
  return sorted[mid]!;
}
