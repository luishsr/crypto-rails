import { ulid } from "ulid";
import type { Money } from "@crypto-rails/events";
import { evaluateBroadcast, type ChainView, type TrackedBroadcast } from "./withdrawals.js";
import { withdrawalFailedKey } from "./idempotency.js";
import type { EventPublisher } from "../io/publisher.js";
import type { Logger } from "../io/logger.js";

/**
 * Per-family chain probe: given a tracked broadcast, report whether our tx is
 * mined, or whether a different tx now occupies the same nonce/sequence slot
 * (a replacement / cancel). Injected so the watcher logic stays chain-agnostic
 * and testable. EVM implements this via getTransactionReceipt + the account's
 * mined nonce; UTXO via checking whether any of the tx's inputs were spent by a
 * different txid (a double-spend / RBF).
 */
export interface BroadcastProbe {
  view(b: TrackedBroadcast): Promise<ChainView>;
}

/** The store of broadcasts we are still waiting on (populated from Kafka). */
export interface BroadcastStore {
  track(b: TrackedBroadcast & { payload: WithdrawalIdentity }): Promise<void>;
  all(): Promise<(TrackedBroadcast & { payload: WithdrawalIdentity })[]>;
  remove(txHash: string): Promise<void>;
}

/** The withdrawal fields we must echo back on `withdrawal.failed`. */
export interface WithdrawalIdentity {
  readonly withdrawalId: string;
  readonly userId: string;
  readonly chain: string;
  readonly asset: string;
  readonly toAddress: string;
  readonly amount: Money;
}

/**
 * Watches broadcast withdrawals and emits `withdrawal.failed` when the chain
 * drops or replaces them, so the orchestrator can release the ledger
 * reservation (Flow 2 in overview.md). The success path (`withdrawal.confirmed`)
 * is handled by the normal confirmation machinery and is NOT this watcher's job.
 */
export class WithdrawalWatcher {
  constructor(
    private readonly store: BroadcastStore,
    private readonly probe: BroadcastProbe,
    private readonly publisher: EventPublisher,
    private readonly dropTtlMs: number, // e.g. 30 min: longer than any sane mempool eviction
    private readonly log: Logger,
  ) {}

  async tick(): Promise<void> {
    for (const tracked of await this.store.all()) {
      const view = await this.probe.view(tracked);
      const outcome = evaluateBroadcast(tracked, view, this.dropTtlMs);

      switch (outcome.status) {
        case "pending":
          continue;
        case "mined":
          // Confirmed elsewhere; stop watching. No event from here.
          await this.store.remove(tracked.txHash);
          continue;
        case "dropped":
        case "replaced": {
          const detail =
            outcome.status === "replaced"
              ? `replaced by ${outcome.replacementTxHash}`
              : `not mined within ${this.dropTtlMs}ms`;
          await this.publisher.withdrawalFailed(
            { ...tracked.payload, reason: outcome.status, detail },
            {
              idempotencyKey: withdrawalFailedKey(tracked.chain, tracked.txHash, outcome.status),
              traceId: ulid(),
              occurredAt: new Date().toISOString(),
            },
          );
          await this.store.remove(tracked.txHash);
          this.log.warn("withdrawal failed", {
            chain: tracked.chain,
            withdrawalId: tracked.payload.withdrawalId,
            reason: outcome.status,
            detail,
          });
          continue;
        }
      }
    }
  }
}
