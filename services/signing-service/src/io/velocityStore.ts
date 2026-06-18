import type { Redis } from "ioredis";

/**
 * Daily VELOCITY cap — a per-(user, asset, day) ceiling on TOTAL value moved,
 * independent of the per-tx cap. Defends against the "many small withdrawals"
 * drain that each individually pass the per-tx check. The reservation is ATOMIC:
 * we add-and-check in one step so two concurrent requests can't both squeak under
 * the cap (the classic TOCTOU double-spend on a counter).
 *
 * Amounts are wei/sats-scale and overflow both float64 AND Redis 64-bit INCRBY,
 * so the total is stored as a DECIMAL STRING and mutated with bigint arithmetic
 * under optimistic concurrency (WATCH/MULTI), not INCRBY.
 */
export interface VelocityReservation {
  ok: boolean;
  /** The total AFTER this reservation if ok, else the unchanged current total. */
  total: string;
}

export interface VelocityStore {
  /** Atomically reserve `amount` against `cap`; no-op + ok:false if it would exceed. */
  reserve(
    userId: string,
    asset: string,
    day: string,
    amount: bigint,
    cap: bigint,
    ttlSeconds: number,
  ): Promise<VelocityReservation>;
  /** Current reserved total (for the cheap pre-check before opening an approval). */
  total(userId: string, asset: string, day: string): Promise<bigint>;
  /** Compensating release if a downstream step fails AFTER reserving. */
  release(userId: string, asset: string, day: string, amount: bigint): Promise<void>;
}

function key(userId: string, asset: string, day: string): string {
  return `vel:${userId}:${asset}:${day}`;
}

export class RedisVelocityStore implements VelocityStore {
  constructor(private readonly redis: Redis) {}

  async total(userId: string, asset: string, day: string): Promise<bigint> {
    const raw = await this.redis.get(key(userId, asset, day));
    return raw === null ? 0n : BigInt(raw);
  }

  async reserve(
    userId: string,
    asset: string,
    day: string,
    amount: bigint,
    cap: bigint,
    ttlSeconds: number,
  ): Promise<VelocityReservation> {
    const k = key(userId, asset, day);
    // Optimistic concurrency: WATCH the key, compute the new total with bigint
    // math, and commit inside MULTI. If another writer touched the key, EXEC
    // returns null and we retry. Bounded retries so a hot key can't spin forever.
    for (let attempt = 0; attempt < 5; attempt++) {
      await this.redis.watch(k);
      const cur = BigInt((await this.redis.get(k)) ?? "0");
      const next = cur + amount;
      if (next > cap) {
        await this.redis.unwatch();
        return { ok: false, total: cur.toString() };
      }
      const res = await this.redis.multi().set(k, next.toString(), "EX", ttlSeconds).exec();
      if (res !== null) return { ok: true, total: next.toString() };
      // EXEC aborted (watched key changed) → retry.
    }
    throw new Error("velocity reservation contended; exhausted retries");
  }

  async release(userId: string, asset: string, day: string, amount: bigint): Promise<void> {
    const k = key(userId, asset, day);
    for (let attempt = 0; attempt < 5; attempt++) {
      await this.redis.watch(k);
      const cur = BigInt((await this.redis.get(k)) ?? "0");
      const next = cur - amount > 0n ? cur - amount : 0n;
      const res = await this.redis.multi().set(k, next.toString()).exec();
      if (res !== null) return;
    }
    throw new Error("velocity release contended; exhausted retries");
  }
}

/** Process-local store for tests and single-node runs. Same atomic semantics. */
export class InMemoryVelocityStore implements VelocityStore {
  private readonly totals = new Map<string, bigint>();

  async total(userId: string, asset: string, day: string): Promise<bigint> {
    return this.totals.get(key(userId, asset, day)) ?? 0n;
  }

  async reserve(
    userId: string,
    asset: string,
    day: string,
    amount: bigint,
    cap: bigint,
    _ttlSeconds: number,
  ): Promise<VelocityReservation> {
    const k = key(userId, asset, day);
    const cur = this.totals.get(k) ?? 0n;
    const next = cur + amount;
    if (next > cap) return { ok: false, total: cur.toString() };
    this.totals.set(k, next);
    return { ok: true, total: next.toString() };
  }

  async release(userId: string, asset: string, day: string, amount: bigint): Promise<void> {
    const k = key(userId, asset, day);
    const cur = this.totals.get(k) ?? 0n;
    const next = cur - amount > 0n ? cur - amount : 0n;
    this.totals.set(k, next);
  }
}
