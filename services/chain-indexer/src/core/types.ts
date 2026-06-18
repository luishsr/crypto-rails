import type { Money } from "@crypto-rails/events";

/**
 * The minimal, chain-agnostic shape every block must expose for reorg tracking.
 * Reorg detection only ever needs (number, hash, parentHash) — the same three
 * fields exist on an EVM header and a Bitcoin block header, which is exactly why
 * a single reorg algorithm can serve both families.
 */
export interface BlockHeader {
  /** Block height. Monotonic on a single chain; NOT globally unique across forks. */
  readonly number: number;
  /** This block's hash — the only globally-unique identity of a block. */
  readonly hash: string;
  /** Hash of the block this one builds on. The backbone of fork detection. */
  readonly parentHash: string;
}

/**
 * A credit observed on-chain to an address we may own. Deliberately flat and
 * family-neutral: an EVM native/ERC-20 transfer and a UTXO output both collapse
 * to "someone received `amount` at `toAddress` in tx `txHash` at position N".
 *
 * `position` disambiguates multiple credits in the same tx and is what makes the
 * deposit idempotency key deterministic: EVM uses the log index (native = 0),
 * UTXO uses the output index (vout). Replaying the same on-chain fact therefore
 * always produces the same key — the at-least-once contract from the envelope.
 */
export interface ObservedCredit {
  readonly txHash: string;
  /** EVM log index / UTXO vout. For a native EVM transfer there is no index
   *  (the whole tx is the credit) so this is 0 and `kind` is "native". */
  readonly position: number;
  readonly kind: "logIndex" | "vout" | "native";
  readonly toAddress: string;
  /** Asset symbol as the chain reports it (e.g. "ETH", "USDC", "BTC"). */
  readonly asset: string;
  readonly amount: Money;
}

/** A fully-ingested block: its header, every tx hash in it, and any credits. */
export interface IndexedBlock {
  readonly header: BlockHeader;
  /** All tx hashes in canonical order — needed to report orphaned txs on reorg. */
  readonly txHashes: readonly string[];
  /** Credits to (potentially) ours; recipient attribution happens downstream. */
  readonly credits: readonly ObservedCredit[];
}

export type ChainFamily = "evm" | "utxo";

/**
 * The seam between "how a chain talks" and "what the indexer does". Both the EVM
 * and UTXO adapters implement this; everything above it (cursor loop, reorg
 * walk, deposit/confirmation tracking) is chain-agnostic and unit-testable
 * because the adapter is injected.
 */
export interface ChainAdapter {
  readonly chain: string;
  readonly family: ChainFamily;

  /** Current best-known tip height. */
  getTipNumber(): Promise<number>;

  /** Header at a height on the *canonical* chain, or null if not yet produced. */
  getHeaderByNumber(height: number): Promise<BlockHeader | null>;

  /**
   * Header by hash. This is the load-bearing call for reorg handling: walking
   * back the *new* branch to the common ancestor follows parentHash links, and
   * those blocks are no longer addressable by height (height is ambiguous during
   * a fork) — only by hash.
   */
  getHeaderByHash(hash: string): Promise<BlockHeader>;

  /** Full ingest of a canonical-height block: header + tx hashes + credits. */
  getBlock(height: number): Promise<IndexedBlock>;
}
