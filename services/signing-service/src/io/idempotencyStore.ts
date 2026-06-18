import type { Redis } from "ioredis";
import type { StoredSignature } from "../core/fingerprint.js";

/**
 * Idempotency cache — the core REPLAY fail-safe. Keyed by the caller's
 * `idempotency_key` (the saga id). The FIRST successful signature is persisted
 * here; every replay returns that exact stored signature and the signer NEVER runs
 * the key again. This is what guarantees a saga retry can't produce a second
 * signature at a different nonce (which would double-spend on chain).
 *
 * We also persist the request `fingerprint`, so a replay carrying the same key but
 * a DIFFERENT transaction is caught upstream (see service.ts → REPLAY_PAYLOAD_MISMATCH).
 */
export interface IdempotencyRecord {
  fingerprint: string;
  signatures: StoredSignature[];
  approvalId: string;
}

export interface IdempotencyStore {
  get(key: string): Promise<IdempotencyRecord | null>;
  /**
   * Store-if-absent (SET NX). Returns the record that ENDS UP stored: the new one
   * if we won the race, or the pre-existing one if a concurrent writer beat us.
   * This makes concurrent duplicate Sign calls converge on a single signature.
   */
  putIfAbsent(key: string, rec: IdempotencyRecord, ttlSeconds: number): Promise<IdempotencyRecord>;
}

function key(idempotencyKey: string): string {
  return `idem:sign:${idempotencyKey}`;
}

export class RedisIdempotencyStore implements IdempotencyStore {
  constructor(private readonly redis: Redis) {}

  async get(idempotencyKey: string): Promise<IdempotencyRecord | null> {
    const raw = await this.redis.get(key(idempotencyKey));
    return raw === null ? null : (JSON.parse(raw) as IdempotencyRecord);
  }

  async putIfAbsent(
    idempotencyKey: string,
    rec: IdempotencyRecord,
    ttlSeconds: number,
  ): Promise<IdempotencyRecord> {
    const ok = await this.redis.set(key(idempotencyKey), JSON.stringify(rec), "EX", ttlSeconds, "NX");
    if (ok === "OK") return rec;
    const existing = await this.get(idempotencyKey);
    return existing ?? rec;
  }
}

/** Process-local cache for tests and single-node runs (clones to avoid aliasing). */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly rows = new Map<string, string>();

  async get(idempotencyKey: string): Promise<IdempotencyRecord | null> {
    const raw = this.rows.get(idempotencyKey);
    return raw === undefined ? null : (JSON.parse(raw) as IdempotencyRecord);
  }

  async putIfAbsent(idempotencyKey: string, rec: IdempotencyRecord): Promise<IdempotencyRecord> {
    const existing = this.rows.get(idempotencyKey);
    if (existing !== undefined) return JSON.parse(existing) as IdempotencyRecord;
    this.rows.set(idempotencyKey, JSON.stringify(rec));
    return rec;
  }
}
