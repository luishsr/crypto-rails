/**
 * A token-bucket rate limiter, one per endpoint. Managed providers bill per
 * request and enforce hard rate caps (Infura/Alchemy compute units); blowing the
 * cap gets us 429s or throttling that look like an outage. The bucket smooths
 * bursts to the contractual rate and lets selection skip an endpoint that has no
 * tokens left rather than earning a 429.
 *
 * Lazy refill: instead of a timer we compute how many tokens have accrued since
 * the last call from the elapsed time — pure, allocation-free, and exact.
 */
export class TokenBucket {
  private tokens: number;
  private lastRefillMs: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSec: number,
    startMs = 0,
    initialTokens?: number,
  ) {
    this.tokens = initialTokens ?? capacity;
    this.lastRefillMs = startMs;
  }

  get available(): number {
    return this.tokens;
  }

  private refill(nowMs: number): void {
    if (nowMs <= this.lastRefillMs) return;
    const accrued = ((nowMs - this.lastRefillMs) / 1000) * this.refillPerSec;
    this.tokens = Math.min(this.capacity, this.tokens + accrued);
    this.lastRefillMs = nowMs;
  }

  /** Try to spend `cost` tokens. Returns false (without spending) if short. */
  tryRemove(nowMs: number, cost = 1): boolean {
    this.refill(nowMs);
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}
