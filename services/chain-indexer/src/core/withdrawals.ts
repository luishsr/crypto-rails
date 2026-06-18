/**
 * Dropped / replaced withdrawal tracking — the pure decision core.
 *
 * When the orchestrator broadcasts a withdrawal it tells us (via the
 * `withdrawal.broadcast` topic) the txHash and the nonce/sequence it used. The
 * chain can then do one of four things to that transaction:
 *
 *   1. mine it                         -> success (handled by deposit/confirm path)
 *   2. mine a DIFFERENT tx with the    -> "replaced" (EVM: same from+nonce, higher
 *      same nonce/sequence                 fee — RBF/speed-up/cancel; UTXO: an input
 *                                          double-spent by another txid)
 *   3. never mine it before TTL        -> "dropped" (fell out of every mempool)
 *   4. mine it then have it orphaned    -> handled by the reorg path, not here
 *
 * We model only the watcher's view; emitting the actual `withdrawal.failed`
 * event is the io layer's job. Keeping this pure means the TTL/replacement rules
 * are unit-testable without a clock or a chain.
 */
export interface TrackedBroadcast {
  readonly chain: string;
  readonly withdrawalId: string;
  readonly txHash: string;
  /** EVM nonce or UTXO input sequence — the slot a replacement would reuse. */
  readonly nonceOrSequence: number;
  /** Sender address (EVM) / first input outpoint (UTXO) identifying the slot. */
  readonly fromKey: string;
  readonly broadcastAtMs: number;
}

/** What the chain currently says about the broadcast's nonce slot. */
export interface ChainView {
  /** Is our exact txHash mined? */
  readonly minedOurs: boolean;
  /** A different tx hash that occupies the same (fromKey, nonce) slot, if any. */
  readonly minedReplacementTxHash?: string;
  readonly nowMs: number;
}

export type BroadcastOutcome =
  | { readonly status: "pending" }
  | { readonly status: "mined" }
  | { readonly status: "replaced"; readonly replacementTxHash: string }
  | { readonly status: "dropped" };

/**
 * Pure evaluation of a tracked broadcast against the current chain view and a
 * drop TTL. Order of checks matters: a replacement is a stronger, earlier signal
 * than a TTL expiry, so we test it first.
 */
export function evaluateBroadcast(
  b: TrackedBroadcast,
  view: ChainView,
  dropTtlMs: number,
): BroadcastOutcome {
  if (view.minedOurs) return { status: "mined" };
  if (view.minedReplacementTxHash && view.minedReplacementTxHash !== b.txHash) {
    return { status: "replaced", replacementTxHash: view.minedReplacementTxHash };
  }
  if (view.nowMs - b.broadcastAtMs >= dropTtlMs) return { status: "dropped" };
  return { status: "pending" };
}
