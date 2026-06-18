/**
 * The topic registry is the single source of truth for the event backbone.
 * Topic naming: `<domain>.<entity>.<event>` in past tense — events are FACTS
 * that already happened, never commands. Commands (imperative) ride request/
 * reply gRPC or dedicated `*.requested` topics that a single owner consumes.
 *
 * Partitioning & retention are encoded here, not in tribal knowledge, because
 * they ARE the ordering and replay contract. See docs/architecture/05-event-processing.md.
 */
export interface TopicSpec {
  name: string;
  partitions: number;
  /** What the partition key MUST be, so per-key ordering is guaranteed. */
  keyedBy: string;
  /** ms; -1 = compacted (keep latest per key) or long retention for replayability. */
  retentionMs: number;
  compacted?: boolean;
  description: string;
}

export const TOPICS = {
  // ---- Chain observation (produced by chain-indexer) ----
  CHAIN_BLOCK_OBSERVED: {
    name: "chain.block.observed",
    partitions: 12,
    keyedBy: "chain",
    retentionMs: 6 * 60 * 60 * 1000, // 6h; cheap, high volume, only for lag monitoring
    description: "Every block header the indexer ingests, per chain. Drives liveness/lag metrics.",
  },
  CHAIN_DEPOSIT_DETECTED: {
    name: "chain.deposit.detected",
    partitions: 24,
    keyedBy: "userId", // ordering per user so their deposit/withdraw saga is serial
    retentionMs: 30 * 24 * 60 * 60 * 1000, // 30d for replay/reconciliation
    description: "Inbound transfer to a user deposit address seen in a block (NOT yet final).",
  },
  CHAIN_DEPOSIT_CONFIRMED: {
    name: "chain.deposit.confirmed",
    partitions: 24,
    keyedBy: "userId",
    retentionMs: 30 * 24 * 60 * 60 * 1000,
    description: "A previously-detected deposit reached the per-asset finality threshold.",
  },
  CHAIN_REORG_DETECTED: {
    name: "chain.reorg.detected",
    partitions: 12,
    keyedBy: "chain",
    retentionMs: 90 * 24 * 60 * 60 * 1000, // keep long: these are incident-grade facts
    description: "Canonical chain changed under us; lists orphaned tx hashes to roll back.",
  },

  // ---- Withdrawal saga (orchestrator <-> signer <-> indexer) ----
  WITHDRAWAL_REQUESTED: {
    name: "withdrawal.requested",
    partitions: 24,
    keyedBy: "userId",
    retentionMs: 30 * 24 * 60 * 60 * 1000,
    description: "User intent to withdraw, after API-side validation. Consumed by orchestrator.",
  },
  WITHDRAWAL_SIGNED: {
    name: "withdrawal.signed",
    partitions: 24,
    keyedBy: "userId",
    retentionMs: 30 * 24 * 60 * 60 * 1000,
    description: "Signing service produced a signature; ready to broadcast.",
  },
  WITHDRAWAL_BROADCAST: {
    name: "withdrawal.broadcast",
    partitions: 24,
    keyedBy: "userId",
    retentionMs: 30 * 24 * 60 * 60 * 1000,
    description: "Transaction submitted to the network; awaiting inclusion.",
  },
  WITHDRAWAL_CONFIRMED: {
    name: "withdrawal.confirmed",
    partitions: 24,
    keyedBy: "userId",
    retentionMs: 30 * 24 * 60 * 60 * 1000,
    description: "Withdrawal reached finality; ledger reservation committed.",
  },
  WITHDRAWAL_FAILED: {
    name: "withdrawal.failed",
    partitions: 24,
    keyedBy: "userId",
    retentionMs: 90 * 24 * 60 * 60 * 1000,
    description: "Dropped/replaced/rejected on chain or by policy; ledger reservation released.",
  },

  // ---- Signing approvals (async human-in-the-loop) ----
  SIGNING_APPROVAL_GRANTED: {
    name: "signing.approval.granted",
    partitions: 6,
    keyedBy: "approvalId",
    retentionMs: 365 * 24 * 60 * 60 * 1000, // compliance: 1y
    description: "Quorum/ceremony approved a WARM/COLD signing request.",
  },

  // ---- Ledger projection (produced by ledger-core for the data lake) ----
  LEDGER_POSTING_RECORDED: {
    name: "ledger.posting.recorded",
    partitions: 12,
    keyedBy: "accountId",
    retentionMs: -1, // long-lived; CDC feed of the immutable ledger into the lake
    description: "Outbox projection of every committed double-entry transaction (CDC to lake).",
  },

  // ---- Dead-letter ----
  DLQ: {
    name: "platform.dlq",
    partitions: 6,
    keyedBy: "originalTopic",
    retentionMs: 14 * 24 * 60 * 60 * 1000,
    description: "Poison messages parked after max retries, with failure context for replay.",
  },
} as const satisfies Record<string, TopicSpec>;

export type TopicKey = keyof typeof TOPICS;
