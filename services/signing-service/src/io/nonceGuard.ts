import type { Redis } from "ioredis";

/**
 * Withdrawal anti-replay / nonce guard. Each sighash encodes the transaction's
 * nonce (EVM) or input outpoint+sequence (UTXO), so the EXACT bytes-to-be-signed
 * uniquely identify an on-chain spend. We bind each sighash digest to exactly one
 * idempotency key the first time we sign it.
 *
 * Threat defended: a compromised/buggy caller replays a signing request under a
 * NEW idempotency key to obtain a second signature over the same payload (or a
 * crafted payload colliding with a prior one). Binding digest → key means the same
 * spend can be authorised under one and only one saga; a reuse under a different
 * key is rejected (REPLAY_SIGHASH_REUSE). Re-asking under the SAME key is fine and
 * is served from the idempotency cache without re-signing.
 */
export interface NonceGuardResult {
  ok: boolean;
  /** The conflicting digest, when a reuse under a different key is detected. */
  conflictDigest?: string;
}

export interface NonceGuard {
  /** Reserve every digest for `idempotencyKey`; fail if any is bound elsewhere. */
  reserve(digests: readonly string[], idempotencyKey: string, ttlSeconds: number): Promise<NonceGuardResult>;
}

function key(digest: string): string {
  return `nonce:sighash:${digest}`;
}

export class RedisNonceGuard implements NonceGuard {
  constructor(private readonly redis: Redis) {}

  async reserve(
    digests: readonly string[],
    idempotencyKey: string,
    ttlSeconds: number,
  ): Promise<NonceGuardResult> {
    for (const d of digests) {
      const ok = await this.redis.set(key(d), idempotencyKey, "EX", ttlSeconds, "NX");
      if (ok !== "OK") {
        const owner = await this.redis.get(key(d));
        if (owner !== null && owner !== idempotencyKey) return { ok: false, conflictDigest: d };
        // Same owner → benign replay of the same saga; keep going.
      }
    }
    return { ok: true };
  }
}

export class InMemoryNonceGuard implements NonceGuard {
  private readonly owners = new Map<string, string>();

  async reserve(digests: readonly string[], idempotencyKey: string): Promise<NonceGuardResult> {
    // Two-phase: detect any cross-key conflict BEFORE mutating, so a partial
    // reservation never half-binds a multi-input UTXO transaction.
    for (const d of digests) {
      const owner = this.owners.get(d);
      if (owner !== undefined && owner !== idempotencyKey) return { ok: false, conflictDigest: d };
    }
    for (const d of digests) this.owners.set(d, idempotencyKey);
    return { ok: true };
  }
}
