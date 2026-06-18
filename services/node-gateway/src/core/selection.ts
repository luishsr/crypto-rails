import { ProviderTier } from "./types.js";

/**
 * A point-in-time, read-only view of one endpoint, with everything the routing
 * decision needs already reduced to primitives. The runtime (io/pool.ts) builds
 * these from live breaker/EWMA/bucket state; the selection function below is
 * PURE over them, which is what makes the failover policy unit-testable.
 */
export interface Candidate {
  readonly id: string;
  readonly tier: ProviderTier;
  /** Breaker closed/half-open AND token-bucket has budget. */
  readonly available: boolean;
  /** Quarantined by the consistency guard (lagging/forked head). */
  readonly quarantined: boolean;
  /** EWMA latency in ms — lower is better. */
  readonly latencyMs: number;
  /** EWMA error rate in [0,1] — lower is better. */
  readonly errorRate: number;
}

/**
 * Routing score: latency penalised by error rate. An endpoint that is fast but
 * flaky should lose to one that is slightly slower but reliable, so each point
 * of error rate inflates the effective latency. Lower score wins.
 */
export function scoreOf(latencyMs: number, errorRate: number): number {
  const ERROR_PENALTY_MS = 1000; // a 100%-error endpoint is treated as +1s latency
  return latencyMs + errorRate * ERROR_PENALTY_MS;
}

/**
 * The failover decision, as one pure function:
 *
 *   1. keep only usable endpoints (available AND not quarantined);
 *   2. among them, take the BEST (lowest) tier present — this is the
 *      self-hosted-first, managed-as-fallback rule;
 *   3. within that tier, pick the lowest score (latency + error penalty);
 *   4. break ties by id so the choice is deterministic.
 *
 * Returns null when every endpoint on the chain is unusable — the caller turns
 * that into a 503, which is the honest answer when we genuinely cannot serve.
 */
export function selectEndpoint(candidates: readonly Candidate[]): Candidate | null {
  const usable = candidates.filter((c) => c.available && !c.quarantined);
  if (usable.length === 0) return null;

  const bestTier = usable.reduce((min, c) => Math.min(min, c.tier), Number.POSITIVE_INFINITY);
  const inTier = usable.filter((c) => c.tier === bestTier);

  return inTier.reduce((best, c) => {
    const cScore = scoreOf(c.latencyMs, c.errorRate);
    const bScore = scoreOf(best.latencyMs, best.errorRate);
    if (cScore < bScore) return c;
    if (cScore === bScore && c.id < best.id) return c; // deterministic tie-break
    return best;
  });
}

/**
 * The ordered fallback list for request hedging: the primary first, then the
 * next-best usable endpoints (which MAY cross into the managed tier). We hedge a
 * read against the next endpoint if the primary is slow, so the order matters.
 */
export function rankCandidates(candidates: readonly Candidate[]): Candidate[] {
  return candidates
    .filter((c) => c.available && !c.quarantined)
    .sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier; // prefer lower tier first
      const d = scoreOf(a.latencyMs, a.errorRate) - scoreOf(b.latencyMs, b.errorRate);
      return d !== 0 ? d : a.id < b.id ? -1 : 1;
    });
}
