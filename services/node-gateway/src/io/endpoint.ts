import { CircuitBreaker, DEFAULT_BREAKER, type BreakerConfig } from "../core/circuitBreaker.js";
import { Ewma } from "../core/ewma.js";
import { TokenBucket } from "../core/tokenBucket.js";
import type { Candidate } from "../core/selection.js";
import type { EndpointConfig } from "../core/types.js";

/**
 * The live, mutable runtime state of a single upstream endpoint: its circuit
 * breaker, latency/error EWMAs, rate-limit bucket and quarantine flag. This is
 * the stateful object the pool mutates on every request; the pure selection
 * logic only ever sees the immutable `Candidate` snapshot it projects via
 * `toCandidate`.
 */
export class Endpoint {
  readonly breaker: CircuitBreaker;
  readonly latency: Ewma;
  readonly errorRate: Ewma;
  readonly bucket: TokenBucket;
  /** Set by the consistency guard; excludes the endpoint from selection. */
  quarantined = false;
  /** Last head height this endpoint reported (for the consistency guard). */
  lastHead: number | null = null;

  constructor(
    readonly cfg: EndpointConfig,
    breakerCfg: BreakerConfig = DEFAULT_BREAKER,
    startMs = 0,
  ) {
    this.breaker = new CircuitBreaker(breakerCfg);
    this.latency = new Ewma(0.2); // reactive but smoothed; ~last 5 samples dominate
    this.errorRate = new Ewma(0.3); // error rate should react a touch faster
    this.bucket = new TokenBucket(cfg.rateCapacity, cfg.rateRefillPerSec, startMs);
  }

  /** Project the immutable snapshot the pure selector consumes. */
  toCandidate(nowMs: number): Candidate {
    return {
      id: this.cfg.id,
      tier: this.cfg.tier,
      // "available" folds breaker + rate budget. We DON'T spend a token here —
      // that happens when the request is actually dispatched — we just check
      // there is budget, so selection doesn't pick an endpoint we'd then 429.
      available: this.breaker.canRequest(nowMs) && this.bucket.available >= 1,
      quarantined: this.quarantined,
      latencyMs: this.latency.value,
      errorRate: this.errorRate.value,
    };
  }

  recordSuccess(latencyMs: number): void {
    this.breaker.onSuccess();
    this.latency.update(latencyMs);
    this.errorRate.update(0);
  }

  recordFailure(nowMs: number, latencyMs: number): void {
    this.breaker.onFailure(nowMs);
    this.latency.update(latencyMs);
    this.errorRate.update(1);
  }
}
