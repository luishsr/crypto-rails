import type { Money } from "./money.js";

/**
 * Deterministic idempotency keys. Kafka is at-least-once and the orchestrator can
 * crash mid-saga, so EVERY command we issue and event we emit carries a key
 * derived only from immutable facts (the withdrawal/deposit identity), never from
 * wall-clock or a random id. A replay therefore reuses the same key and the
 * downstream upsert (ledger / Kafka consumer) is a no-op. These mirror the keys
 * ledger-core itself uses (e.g. `<reservationId>:commit`) so both ends agree.
 */

// ---- Withdrawal saga ----

/** Reserve is keyed by the withdrawal id: one hold per withdrawal, ever. */
export function reserveKey(withdrawalId: string): string {
  return `withdrawal:${withdrawalId}:reserve`;
}

/** Sign is keyed by the withdrawal id: the signer returns the same signature on replay. */
export function signKey(withdrawalId: string): string {
  return `withdrawal:${withdrawalId}:sign`;
}

/** Emitted `withdrawal.broadcast` fact key. */
export function broadcastKey(withdrawalId: string): string {
  return `withdrawal:${withdrawalId}:broadcast`;
}

/** Emitted `withdrawal.failed` fact key (orchestrator-side compensation). */
export function withdrawalFailedKey(withdrawalId: string): string {
  return `withdrawal:${withdrawalId}:failed`;
}

// ---- Deposit saga ----

/**
 * Deposit credit/sweep/reversal keys. The anchor is the on-chain position
 * (chain, txHash, vout|logIndex) so a re-detected deposit dedupes, with the
 * lifecycle phase namespaced because detected/confirmed/reversed are distinct
 * facts about the same credit that must each apply exactly once.
 */
// `logIndex`/`vout` are optional AND may be explicitly undefined (they come from
// zod `.optional()` payloads), so the types spell out `| undefined` to satisfy
// exactOptionalPropertyTypes when a whole event payload is passed straight in.
interface ChainPosition {
  txHash: string;
  logIndex?: number | undefined;
  vout?: number | undefined;
}

function position(meta: ChainPosition): string {
  return `${meta.txHash}:${meta.logIndex ?? meta.vout ?? 0}`;
}

export function depositCreditKey(chain: string, meta: ChainPosition): string {
  return `deposit:credit:${chain}:${position(meta)}`;
}

export function depositSweepKey(chain: string, meta: ChainPosition): string {
  return `deposit:sweep:${chain}:${position(meta)}`;
}

/** Reversal of an orphaned pending credit, keyed additionally by the reorg tip. */
export function depositReversalKey(chain: string, txHash: string, newTipHash: string): string {
  return `deposit:reversal:${chain}:${txHash}:${newTipHash}`;
}

/** A compact reference string for a posting, for the ledger's human-readable audit. */
export function depositReference(phase: string, chain: string, amount: Money, meta: { txHash: string }): string {
  return `deposit:${phase}:${chain}:${meta.txHash}:${amount.units}${amount.asset}`;
}
