import type { Redis } from "ioredis";

/**
 * Per-user withdrawal history — the baseline the fat-finger OUTLIER check compares
 * against. We keep a short rolling window of recent amounts per (user, asset); the
 * guard uses their median so a single large-but-legitimate prior tx can't skew it.
 * Successful signings append here.
 */
export interface HistoryStore {
  recent(userId: string, asset: string): Promise<string[]>;
  record(userId: string, asset: string, amountMinor: string): Promise<void>;
}

function key(userId: string, asset: string): string {
  return `hist:${userId}:${asset}`;
}

const WINDOW = 50;

export class RedisHistoryStore implements HistoryStore {
  constructor(private readonly redis: Redis) {}
  async recent(userId: string, asset: string): Promise<string[]> {
    return this.redis.lrange(key(userId, asset), 0, WINDOW - 1);
  }
  async record(userId: string, asset: string, amountMinor: string): Promise<void> {
    const k = key(userId, asset);
    await this.redis.multi().lpush(k, amountMinor).ltrim(k, 0, WINDOW - 1).exec();
  }
}

export class InMemoryHistoryStore implements HistoryStore {
  private readonly rows = new Map<string, string[]>();
  async recent(userId: string, asset: string): Promise<string[]> {
    return [...(this.rows.get(key(userId, asset)) ?? [])];
  }
  async record(userId: string, asset: string, amountMinor: string): Promise<void> {
    const k = key(userId, asset);
    const list = this.rows.get(k) ?? [];
    list.unshift(amountMinor);
    this.rows.set(k, list.slice(0, WINDOW));
  }
}
