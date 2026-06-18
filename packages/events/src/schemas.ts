import { z } from "zod";
import { event } from "./envelope.js";

/**
 * Concrete event payload schemas. These are the wire contract for the async
 * world; every producer validates before publish and every consumer validates
 * after fetch. A `Money` is always { asset, units (minor, string), scale } —
 * never a JS number, because 1e18 wei overflows float64 (ADR-0005).
 */
export const Money = z.object({
  asset: z.string(),
  units: z.string().regex(/^-?\d+$/), // signed integer minor units
  scale: z.number().int().nonnegative(),
});
export type Money = z.infer<typeof Money>;

const chainRef = {
  chain: z.string(),
  txHash: z.string(),
  blockNumber: z.number().int().nonnegative(),
  blockHash: z.string(),
  logIndex: z.number().int().nonnegative().optional(), // EVM token transfers
  vout: z.number().int().nonnegative().optional(), // UTXO output index
};

// ---- Chain observation ----
export const DepositDetected = event(
  "chain.deposit.detected",
  z.object({
    ...chainRef,
    userId: z.string(),
    address: z.string(),
    amount: Money,
    confirmations: z.number().int().nonnegative(),
    requiredConfirmations: z.number().int().positive(),
  })
);

export const DepositConfirmed = event(
  "chain.deposit.confirmed",
  z.object({
    ...chainRef,
    userId: z.string(),
    address: z.string(),
    amount: Money,
  })
);

export const ReorgDetected = event(
  "chain.reorg.detected",
  z.object({
    chain: z.string(),
    /** Depth of the rollback in blocks. */
    depth: z.number().int().positive(),
    /** New canonical tip we re-anchored to. */
    newTipHash: z.string(),
    newTipNumber: z.number().int().nonnegative(),
    /** Tx hashes that were in orphaned blocks and must be re-evaluated. */
    orphanedTxHashes: z.array(z.string()),
  })
);

// ---- Withdrawal saga ----
const withdrawalBase = {
  withdrawalId: z.string(),
  userId: z.string(),
  chain: z.string(),
  asset: z.string(),
  toAddress: z.string(),
  amount: Money,
};

export const WithdrawalRequested = event(
  "withdrawal.requested",
  z.object({
    ...withdrawalBase,
    /** Hard ceiling on network fee the user pre-authorized (fat-finger guard). */
    maxNetworkFee: Money,
  })
);

export const WithdrawalSigned = event(
  "withdrawal.signed",
  z.object({ ...withdrawalBase, signedTxHex: z.string(), approvalId: z.string() })
);

export const WithdrawalBroadcast = event(
  "withdrawal.broadcast",
  z.object({ ...withdrawalBase, txHash: z.string(), nonceOrSequence: z.number().int() })
);

export const WithdrawalConfirmed = event(
  "withdrawal.confirmed",
  z.object({ ...withdrawalBase, txHash: z.string(), actualNetworkFee: Money })
);

export const WithdrawalFailed = event(
  "withdrawal.failed",
  z.object({
    ...withdrawalBase,
    reason: z.enum(["dropped", "replaced", "reverted", "policy_rejected", "insufficient_funds"]),
    detail: z.string(),
  })
);

// ---- Signing approvals ----
export const SigningApprovalGranted = event(
  "signing.approval.granted",
  z.object({
    approvalId: z.string(),
    withdrawalId: z.string(),
    tier: z.enum(["hot", "warm", "cold"]),
    approvers: z.array(z.string()), // operator ids who signed off (dual-control audit)
  })
);

// ---- Ledger CDC ----
export const LedgerPostingRecorded = event(
  "ledger.posting.recorded",
  z.object({
    transactionId: z.string(),
    reference: z.string(),
    postings: z.array(z.object({ accountId: z.string(), amount: Money })),
    metadata: z.record(z.string()),
  })
);

/** Discriminated union of every event the platform emits. */
export const AnyEvent = z.discriminatedUnion("eventType", [
  DepositDetected,
  DepositConfirmed,
  ReorgDetected,
  WithdrawalRequested,
  WithdrawalSigned,
  WithdrawalBroadcast,
  WithdrawalConfirmed,
  WithdrawalFailed,
  SigningApprovalGranted,
  LedgerPostingRecorded,
]);
export type AnyEvent = z.infer<typeof AnyEvent>;
