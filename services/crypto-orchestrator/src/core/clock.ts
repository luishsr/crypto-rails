/**
 * A clock seam. Timestamps are I/O too: injecting `now()` keeps the saga's
 * `occurredAt`/`updatedAt` deterministic in tests and lets the batcher's window
 * be driven by a fake timer with no real waiting.
 */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };
