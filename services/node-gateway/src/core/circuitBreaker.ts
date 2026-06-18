/**
 * A per-endpoint circuit breaker. The point is to stop hammering a dead provider
 * (which wastes latency budget and can worsen an incident) and to give it a
 * controlled path back to service.
 *
 *   closed     → normal; count consecutive failures.
 *   open       → tripped; reject immediately until `openMs` elapses.
 *   half_open  → allow a limited number of trial requests; one success closes
 *                the breaker, one failure re-opens it.
 *
 * The clock is injected as an argument to every method rather than read from
 * Date.now(), so state transitions are fully deterministic in tests.
 */
export type BreakerState = "closed" | "open" | "half_open";

export interface BreakerConfig {
  /** Consecutive failures that trip a closed breaker. */
  readonly failureThreshold: number;
  /** How long a breaker stays open before allowing trial traffic. */
  readonly openMs: number;
  /** Concurrent trial requests permitted while half-open. */
  readonly halfOpenMaxProbes: number;
}

export const DEFAULT_BREAKER: BreakerConfig = {
  failureThreshold: 5,
  openMs: 10_000,
  halfOpenMaxProbes: 1,
};

export class CircuitBreaker {
  private state: BreakerState = "closed";
  private consecutiveFailures = 0;
  private openedAtMs = 0;
  private probesInFlight = 0;

  constructor(private readonly cfg: BreakerConfig = DEFAULT_BREAKER) {}

  get current(): BreakerState {
    return this.state;
  }

  /**
   * May a request be dispatched right now? Also performs the time-based
   * open→half_open transition, so callers don't need a separate "tick".
   */
  canRequest(nowMs: number): boolean {
    if (this.state === "open") {
      if (nowMs - this.openedAtMs >= this.cfg.openMs) {
        this.state = "half_open";
        this.probesInFlight = 0;
      } else {
        return false;
      }
    }
    if (this.state === "half_open") {
      if (this.probesInFlight >= this.cfg.halfOpenMaxProbes) return false;
      this.probesInFlight += 1;
      return true;
    }
    return true; // closed
  }

  onSuccess(): void {
    // Any success fully heals the breaker: a single good trial in half-open
    // closes it, and successes in closed reset the failure streak.
    this.state = "closed";
    this.consecutiveFailures = 0;
    this.probesInFlight = 0;
  }

  onFailure(nowMs: number): void {
    this.consecutiveFailures += 1;
    if (this.state === "half_open") {
      // The trial failed; go straight back to open and restart the timer.
      this.trip(nowMs);
      return;
    }
    if (this.consecutiveFailures >= this.cfg.failureThreshold) {
      this.trip(nowMs);
    }
  }

  private trip(nowMs: number): void {
    this.state = "open";
    this.openedAtMs = nowMs;
    this.probesInFlight = 0;
  }
}
