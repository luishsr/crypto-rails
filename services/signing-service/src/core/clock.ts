/**
 * Time is an injected dependency so velocity windows, approval timestamps and the
 * audit log are deterministic under test. Every place that needs "now" takes a
 * Clock; production wires `systemClock`, tests wire a frozen/controllable one.
 */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** UTC `YYYYMMDD` bucket — the key suffix for the daily velocity window. */
export function dayBucket(d: Date): string {
  return d.toISOString().slice(0, 10).replace(/-/g, "");
}
