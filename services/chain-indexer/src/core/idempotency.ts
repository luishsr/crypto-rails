import type { ObservedCredit } from "./types.js";

/**
 * Deterministic idempotency keys. The envelope contract (events/envelope.ts)
 * requires every state-mutating emit to carry a key derived ONLY from the
 * triggering on-chain fact, so that an at-least-once replay of the same fact
 * carries the same key and downstream upserts are no-ops.
 *
 * The anchor is (chain, txHash, position) — position being the EVM log index or
 * the UTXO vout. We additionally namespace by lifecycle phase: `detected` and
 * `confirmed` are distinct facts about the same credit and must dedupe
 * independently (you can receive each exactly once).
 */
export function depositKey(
  chain: string,
  credit: Pick<ObservedCredit, "txHash" | "position" | "kind">,
  phase: "detected" | "confirmed",
): string {
  return `${chain}:deposit:${phase}:${credit.txHash}:${credit.kind}:${credit.position}`;
}

/**
 * A reorg is keyed by (chain, new tip hash, depth). The new tip hash uniquely
 * identifies the branch switch, and depth guards the (rare) case of two distinct
 * reorgs re-anchoring to the same new tip at different depths.
 */
export function reorgKey(chain: string, newTipHash: string, depth: number): string {
  return `${chain}:reorg:${newTipHash}:${depth}`;
}

/**
 * Withdrawal failure key: (chain, txHash, reason). A dropped tx and a later
 * detected replacement are different facts and must not collapse into one.
 */
export function withdrawalFailedKey(chain: string, txHash: string, reason: string): string {
  return `${chain}:withdrawal-failed:${reason}:${txHash}`;
}

/**
 * Withdrawal success key: (chain, txHash). The confirmer may re-emit on restart;
 * this key makes the ledger CommitReservation idempotent for the same on-chain tx.
 */
export function withdrawalConfirmedKey(chain: string, txHash: string): string {
  return `${chain}:withdrawal-confirmed:${txHash}`;
}
