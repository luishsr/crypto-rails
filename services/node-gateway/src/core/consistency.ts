/**
 * The consistency guard. Load-balancing across providers is dangerous if one of
 * them is on a different version of reality: a provider stuck on a stale head, or
 * briefly on the wrong side of a fork, will hand the indexer blocks/logs that
 * disagree with everyone else and silently corrupt downstream state.
 *
 * So we periodically compare every provider's reported head height and quarantine
 * the outliers. Quarantined endpoints are excluded from selection until they
 * re-converge. This is a pure function of the reported heights.
 */
export interface HeadReport {
  readonly endpointId: string;
  /** Latest block height the endpoint reports, or null if the probe failed. */
  readonly height: number | null;
}

export interface ConsistencyConfig {
  /**
   * How far below the consensus head an endpoint may be before quarantine.
   * Providers are never perfectly in lock-step (propagation + polling jitter),
   * so a small slack avoids flapping. ~3 blocks tolerates one or two blocks of
   * normal skew while still catching a genuinely stuck node.
   */
  readonly maxLagBlocks: number;
  /**
   * How far ABOVE consensus is suspicious. A provider reporting a height nobody
   * else has seen is either first-to-propagate (benign, transient) or on a fork
   * (dangerous). We quarantine beyond this margin to be safe; it self-heals once
   * others catch up.
   */
  readonly maxLeadBlocks: number;
}

export const DEFAULT_CONSISTENCY: ConsistencyConfig = { maxLagBlocks: 3, maxLeadBlocks: 2 };

/**
 * Consensus head = the median of the live reports. Median (not max) so a single
 * forked/buggy provider reporting a wildly high number cannot drag the reference
 * up and cause everyone else to be quarantined for "lagging".
 */
export function consensusHeight(reports: readonly HeadReport[]): number | null {
  const live = reports.map((r) => r.height).filter((h): h is number => h !== null).sort((a, b) => a - b);
  if (live.length === 0) return null;
  const mid = Math.floor(live.length / 2);
  // For an even count, take the lower-middle: conservative (favours not being
  // ahead of reality) and avoids fractional heights.
  return live.length % 2 === 0 ? live[mid - 1]! : live[mid]!;
}

/** The set of endpoint ids to quarantine given the latest head reports. */
export function quarantineOutliers(
  reports: readonly HeadReport[],
  cfg: ConsistencyConfig = DEFAULT_CONSISTENCY,
): Set<string> {
  const consensus = consensusHeight(reports);
  const quarantined = new Set<string>();
  if (consensus === null) return quarantined; // nothing live to compare against

  for (const r of reports) {
    // A failed probe isn't a consistency outlier; the circuit breaker owns that
    // failure mode. We only judge endpoints that actually answered.
    if (r.height === null) continue;
    if (r.height < consensus - cfg.maxLagBlocks) quarantined.add(r.endpointId); // stale
    else if (r.height > consensus + cfg.maxLeadBlocks) quarantined.add(r.endpointId); // forked/ahead
  }
  return quarantined;
}
