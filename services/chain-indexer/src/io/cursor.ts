import type { Redis } from "ioredis";
import type { BlockRecord } from "../core/reorg.js";
import { BlockHistory } from "../core/reorg.js";

/**
 * Redis-backed persistence for a single chain's indexing position. Two pieces of
 * durable state survive a restart:
 *
 *   - the cursor: the next height to process (so we resume exactly where we
 *     stopped — combined with idempotent emits this gives at-least-once with no
 *     gaps);
 *   - the recent-hash history: the ring buffer of block records that reorg
 *     detection compares against. We persist it so a restart mid-fork doesn't
 *     blind us to a reorg that straddles the downtime.
 *
 * Redis (not Postgres) because this is hot, per-block, and reconstructible: if
 * Redis is wiped we re-derive it by re-scanning from a safe height; it is a
 * cache of chain facts, not a source of truth for value.
 */
export class CursorStore {
  constructor(
    private readonly redis: Redis,
    private readonly chain: string,
    private readonly historyDepth: number,
  ) {}

  private get cursorKey(): string {
    return `indexer:${this.chain}:cursor`;
  }
  private get historyKey(): string {
    return `indexer:${this.chain}:history`; // a sorted set: score = height, member = JSON record
  }

  /** Next height to process, or `fallback` (e.g. tip - confs) on a cold start. */
  async getCursor(fallback: number): Promise<number> {
    const raw = await this.redis.get(this.cursorKey);
    return raw === null ? fallback : Number(raw);
  }

  async setCursor(height: number): Promise<void> {
    await this.redis.set(this.cursorKey, String(height));
  }

  /** Load the persisted ring buffer into a pure in-memory BlockHistory. */
  async loadHistory(): Promise<BlockHistory> {
    const history = new BlockHistory(this.historyDepth);
    const members = await this.redis.zrange(this.historyKey, 0, -1);
    for (const m of members) history.record(JSON.parse(m) as BlockRecord);
    return history;
  }

  /** Persist one canonical block and trim the sorted set to `historyDepth`. */
  async appendHistory(rec: BlockRecord): Promise<void> {
    const tx = this.redis.multi();
    tx.zadd(this.historyKey, rec.number, JSON.stringify(rec));
    // Keep only the top `historyDepth` by rank; ZREMRANGEBYRANK removes the
    // lowest-scored (oldest) members beyond the window.
    tx.zremrangebyrank(this.historyKey, 0, -this.historyDepth - 1);
    await tx.exec();
  }

  /** Drop persisted history strictly above `height` (reorg rewind). */
  async truncateHistoryAbove(height: number): Promise<void> {
    await this.redis.zremrangebyscore(this.historyKey, `(${height}`, "+inf");
  }
}
