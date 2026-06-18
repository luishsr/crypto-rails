import type { Redis } from "ioredis";
import type { PendingCredit, PendingCreditStore } from "../core/depositSaga.js";

/**
 * Redis-backed record of un-confirmed deposit credits, indexed by (chain, txHash)
 * so a reorg can find and reverse exactly the credits whose blocks were orphaned.
 * A hash per tx holds the credits (a tx can pay several vouts); a reverse index
 * maps a record key back to its tx so `remove` is O(1).
 */
export class RedisPendingCreditStore implements PendingCreditStore {
  constructor(private readonly redis: Redis) {}

  private txKey(chain: string, txHash: string): string {
    return `deposit:pending:${chain}:${txHash}`;
  }
  private ownerKey(recordKey: string): string {
    return `deposit:pending:owner:${recordKey}`;
  }

  async put(c: PendingCredit): Promise<void> {
    const tx = this.redis.multi();
    tx.hset(this.txKey(c.chain, c.txHash), c.recordKey, JSON.stringify(c));
    tx.set(this.ownerKey(c.recordKey), `${c.chain}:${c.txHash}`);
    await tx.exec();
  }

  async getByTx(chain: string, txHash: string): Promise<PendingCredit[]> {
    const map = await this.redis.hgetall(this.txKey(chain, txHash));
    return Object.values(map).map((v) => JSON.parse(v) as PendingCredit);
  }

  async remove(recordKey: string): Promise<void> {
    const owner = await this.redis.get(this.ownerKey(recordKey));
    if (owner === null) return;
    const sep = owner.indexOf(":");
    const chain = owner.slice(0, sep);
    const txHash = owner.slice(sep + 1);
    const tx = this.redis.multi();
    tx.hdel(this.txKey(chain, txHash), recordKey);
    tx.del(this.ownerKey(recordKey));
    await tx.exec();
  }
}

/** In-memory variant for tests/local runs. */
export class InMemoryPendingCreditStore implements PendingCreditStore {
  private readonly byTx = new Map<string, Map<string, PendingCredit>>();

  private k(chain: string, txHash: string): string {
    return `${chain}:${txHash}`;
  }

  async put(c: PendingCredit): Promise<void> {
    const k = this.k(c.chain, c.txHash);
    const inner = this.byTx.get(k) ?? new Map<string, PendingCredit>();
    inner.set(c.recordKey, c);
    this.byTx.set(k, inner);
  }

  async getByTx(chain: string, txHash: string): Promise<PendingCredit[]> {
    return [...(this.byTx.get(this.k(chain, txHash))?.values() ?? [])];
  }

  async remove(recordKey: string): Promise<void> {
    for (const inner of this.byTx.values()) {
      if (inner.delete(recordKey)) return;
    }
  }
}
