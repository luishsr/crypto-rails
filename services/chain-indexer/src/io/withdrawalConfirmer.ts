import { ulid } from "ulid";
import type { PublicClient, Hash } from "viem";
import type { Money } from "@crypto-rails/events";
import { withdrawalConfirmedKey, withdrawalFailedKey } from "../core/idempotency.js";
import type { EventPublisher } from "./publisher.js";
import type { Logger } from "./logger.js";

/**
 * Watches broadcast EVM withdrawals and emits the SUCCESS fact
 * `withdrawal.confirmed` once the transaction reaches per-chain finality, so the
 * orchestrator can commit the ledger reservation (Flow 2). The dropped/replaced
 * FAILURE path is the WithdrawalWatcher's job; this is the happy path the demo
 * exercises end to end against anvil.
 *
 * Confirmation = receipt exists AND (tip − minedBlock + 1) ≥ requiredConfirmations.
 * `actualNetworkFee` is read from the receipt (gasUsed × effectiveGasPrice) so the
 * ledger commits the REAL fee and refunds the unused remainder of the reservation.
 */
export interface WatchedWithdrawal {
  withdrawalId: string;
  userId: string;
  chain: string;
  asset: string;
  scale: number;
  toAddress: string;
  amount: Money;
  txHash: string;
}

export class WithdrawalConfirmer {
  private readonly pending = new Map<string, WatchedWithdrawal>();

  constructor(
    private readonly client: PublicClient,
    private readonly requiredConfirmations: number,
    private readonly publisher: EventPublisher,
    private readonly log: Logger,
  ) {}

  /** Begin watching a broadcast withdrawal (called from the Kafka consumer). */
  track(w: WatchedWithdrawal): void {
    if (!this.pending.has(w.txHash)) {
      this.pending.set(w.txHash, w);
      this.log.info("watching withdrawal for confirmation", {
        withdrawalId: w.withdrawalId,
        txHash: w.txHash,
        requiredConfirmations: this.requiredConfirmations,
      });
    }
  }

  async tick(): Promise<void> {
    if (this.pending.size === 0) return;
    const tip = await this.client.getBlockNumber();

    for (const w of [...this.pending.values()]) {
      let receipt;
      try {
        receipt = await this.client.getTransactionReceipt({ hash: w.txHash as Hash });
      } catch {
        continue; // not mined yet (receipt not found) — keep waiting
      }

      if (receipt.status === "reverted") {
        await this.publisher.withdrawalFailed(
          {
            withdrawalId: w.withdrawalId,
            userId: w.userId,
            chain: w.chain,
            asset: w.asset,
            toAddress: w.toAddress,
            amount: w.amount,
            reason: "reverted",
            detail: `tx ${w.txHash} reverted on chain`,
          },
          { idempotencyKey: withdrawalFailedKey(w.chain, w.txHash, "reverted"), traceId: ulid(), occurredAt: new Date().toISOString() },
        );
        this.pending.delete(w.txHash);
        continue;
      }

      const confirmations = Number(tip - receipt.blockNumber) + 1;
      if (confirmations < this.requiredConfirmations) continue;

      const fee = receipt.gasUsed * receipt.effectiveGasPrice;
      await this.publisher.withdrawalConfirmed(
        {
          withdrawalId: w.withdrawalId,
          userId: w.userId,
          chain: w.chain,
          asset: w.asset,
          toAddress: w.toAddress,
          amount: w.amount,
          txHash: w.txHash,
          actualNetworkFee: { asset: w.asset, units: fee.toString(), scale: w.scale },
        },
        { idempotencyKey: withdrawalConfirmedKey(w.chain, w.txHash), traceId: ulid(), occurredAt: new Date().toISOString() },
      );
      this.pending.delete(w.txHash);
      this.log.info("withdrawal confirmed", { withdrawalId: w.withdrawalId, txHash: w.txHash, confirmations });
    }
  }
}
