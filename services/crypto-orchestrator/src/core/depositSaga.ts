import type { z } from "zod";
// Runtime import: referenced via `typeof` to derive payload types (needs a value).
import { DepositDetected, DepositConfirmed, ReorgDetected } from "@crypto-rails/events";

import type { LedgerClient, Posting } from "../grpc/ledger.js";
import type { AccountResolver } from "./accountResolver.js";
import type { Logger } from "../io/logger.js";
import { negate, type Money } from "./money.js";
import {
  depositCreditKey,
  depositSweepKey,
  depositReversalKey,
  depositReference,
} from "./idempotency.js";

type DetectedPayload = z.infer<typeof DepositDetected>["payload"];
type ConfirmedPayload = z.infer<typeof DepositConfirmed>["payload"];
type ReorgPayload = z.infer<typeof ReorgDetected>["payload"];

/** Ledger account ids. The hot pool is a deterministic system account; the user's
 *  pending bucket is `pending:<userAccountId>` (ledger-core GetBalance reads it as
 *  `pending_incoming`); the spendable wallet is the resolved user account. */
function hotAccount(asset: string): string {
  return `sys:HOT:${asset}`;
}
function pendingAccount(userAccountId: string): string {
  return `pending:${userAccountId}`;
}

/**
 * Record of a pending credit we posted on `detected` but have NOT yet confirmed.
 * We keep it so a reorg can reverse exactly the credits whose blocks were
 * orphaned. It is durable (Redis) so the reversal survives a restart.
 */
export interface PendingCredit {
  recordKey: string;
  chain: string;
  txHash: string;
  userId: string;
  userAccountId: string;
  amount: Money;
}

export interface PendingCreditStore {
  put(credit: PendingCredit): Promise<void>;
  /** All still-pending credits for an orphaned tx (a tx may credit several vouts). */
  getByTx(chain: string, txHash: string): Promise<PendingCredit[]>;
  remove(recordKey: string): Promise<void>;
}

/**
 * Deposit saga (Flow 1). Two-phase so we are reorg-safe: `detected` credits the
 * user's pending bucket the moment funds are seen; `confirmed` sweeps that into
 * spendable balance once the block passes finality; `reorg` reverses any pending
 * credit whose block was orphaned with a compensating posting.
 *
 * Every posting is idempotent on the ledger via a key derived from the on-chain
 * position (chain, txHash, vout|logIndex), so an at-least-once replay of the same
 * fact double-posts nothing.
 */
export class DepositSaga {
  constructor(
    private readonly ledger: LedgerClient,
    private readonly resolver: AccountResolver,
    private readonly pending: PendingCreditStore,
    private readonly log: Logger,
  ) {}

  /** `chain.deposit.detected` → credit pending_incoming (debit hot pool). */
  async onDetected(p: DetectedPayload): Promise<void> {
    const userAccountId = await this.resolver.resolveUserAccount(p.userId, p.amount.asset);
    const recordKey = depositCreditKey(p.chain, p);

    const postings: Posting[] = [
      { accountId: hotAccount(p.amount.asset), amount: negate(p.amount) }, // value leaves the pool
      { accountId: pendingAccount(userAccountId), amount: p.amount }, // ...into the user's pending bucket
    ];
    await this.ledger.postTransaction({
      idempotencyKey: recordKey,
      reference: depositReference("detected", p.chain, p.amount, p),
      postings,
      metadata: this.meta(p, "detected"),
    });

    await this.pending.put({ recordKey, chain: p.chain, txHash: p.txHash, userId: p.userId, userAccountId, amount: p.amount });
    this.log.info("deposit detected → pending credited", { chain: p.chain, txHash: p.txHash, userId: p.userId });
  }

  /** `chain.deposit.confirmed` → sweep pending_incoming into spendable balance. */
  async onConfirmed(p: ConfirmedPayload): Promise<void> {
    const userAccountId = await this.resolver.resolveUserAccount(p.userId, p.amount.asset);

    const postings: Posting[] = [
      { accountId: pendingAccount(userAccountId), amount: negate(p.amount) }, // drain the pending bucket
      { accountId: userAccountId, amount: p.amount }, // credit spendable balance
    ];
    await this.ledger.postTransaction({
      idempotencyKey: depositSweepKey(p.chain, p),
      reference: depositReference("confirmed", p.chain, p.amount, p),
      postings,
      metadata: this.meta(p, "confirmed"),
    });

    // Final now: a credit that has confirmed can no longer be orphaned, so drop
    // the reorg-reversal record.
    await this.pending.remove(depositCreditKey(p.chain, p));
    this.log.info("deposit confirmed → swept to available", { chain: p.chain, txHash: p.txHash, userId: p.userId });
  }

  /**
   * `chain.reorg.detected` → reverse every still-pending credit whose block was
   * orphaned. We only ever reverse credits that have NOT confirmed; finalised
   * deposits live below the reorg horizon and are never touched.
   */
  async onReorg(p: ReorgPayload): Promise<void> {
    for (const txHash of p.orphanedTxHashes) {
      const credits = await this.pending.getByTx(p.chain, txHash);
      for (const c of credits) {
        const postings: Posting[] = [
          { accountId: pendingAccount(c.userAccountId), amount: negate(c.amount) }, // remove the pending credit
          { accountId: hotAccount(c.amount.asset), amount: c.amount }, // value returns to the pool
        ];
        await this.ledger.postTransaction({
          idempotencyKey: depositReversalKey(p.chain, txHash, p.newTipHash),
          reference: `deposit:reorg-reversal:${p.chain}:${txHash}`,
          postings,
          metadata: {
            chain: p.chain,
            tx_hash: txHash,
            phase: "reorg_reversal",
            new_tip_hash: p.newTipHash,
            reorg_depth: String(p.depth),
          },
        });
        await this.pending.remove(c.recordKey);
        this.log.warn("orphaned deposit reversed", { chain: p.chain, txHash, userId: c.userId });
      }
    }
  }

  private meta(p: { chain: string; txHash: string; blockNumber: number; blockHash: string }, phase: string): Record<string, string> {
    return {
      chain: p.chain,
      tx_hash: p.txHash,
      block_number: String(p.blockNumber),
      block_hash: p.blockHash,
      phase,
    };
  }
}
