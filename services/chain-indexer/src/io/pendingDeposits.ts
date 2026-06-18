import type { Redis } from "ioredis";
import type { Money } from "@crypto-rails/events";

/**
 * A deposit that has been *detected* (emitted at 1 confirmation) and is awaiting
 * finality before we emit *confirmed*. Persisted in Redis keyed by the deposit's
 * deterministic idempotency key so a restart resumes confirmation tracking, and
 * so a duplicate detection is an idempotent overwrite rather than a double-emit.
 */
export interface PendingDeposit {
  readonly idemKey: string;
  readonly chain: string;
  readonly userId: string;
  readonly address: string;
  readonly txHash: string;
  readonly kind: "logIndex" | "vout" | "native";
  readonly position: number;
  readonly blockNumber: number;
  readonly blockHash: string;
  readonly asset: string;
  readonly amount: Money;
  readonly traceId: string;
}

export class PendingDepositStore {
  constructor(
    private readonly redis: Redis,
    private readonly chain: string,
  ) {}

  private get setKey(): string {
    // A Redis hash: field = idemKey, value = JSON. Scanning a single hash to find
    // newly-final deposits is cheap at our volumes; a sorted-set-by-block index
    // is the obvious optimisation if pending counts ever grow large.
    return `indexer:${this.chain}:pending-deposits`;
  }

  async put(d: PendingDeposit): Promise<void> {
    await this.redis.hset(this.setKey, d.idemKey, JSON.stringify(d));
  }

  async all(): Promise<PendingDeposit[]> {
    const map = await this.redis.hgetall(this.setKey);
    return Object.values(map).map((v) => JSON.parse(v) as PendingDeposit);
  }

  async has(idemKey: string): Promise<boolean> {
    return (await this.redis.hexists(this.setKey, idemKey)) === 1;
  }

  async remove(idemKey: string): Promise<void> {
    await this.redis.hdel(this.setKey, idemKey);
  }

  /** Drop deposits whose block was orphaned by a reorg (blockNumber > height). */
  async removeAbove(height: number): Promise<string[]> {
    const dropped: string[] = [];
    for (const d of await this.all()) {
      if (d.blockNumber > height) {
        await this.remove(d.idemKey);
        dropped.push(d.idemKey);
      }
    }
    return dropped;
  }
}
