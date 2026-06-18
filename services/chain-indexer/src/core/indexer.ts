import { ulid } from "ulid";
import type { ChainConfig } from "./finality.js";
import type { ChainAdapter, IndexedBlock } from "./types.js";
import { BlockHistory, detectReorg, type BlockRecord } from "./reorg.js";
import { confirmationsOf, isFinal } from "./confirmations.js";
import { depositKey, reorgKey } from "./idempotency.js";
import type { CursorStore } from "../io/cursor.js";
import type { CachingWalletResolver } from "../io/walletResolver.js";
import type { EventPublisher } from "../io/publisher.js";
import { PendingDepositStore, type PendingDeposit } from "../io/pendingDeposits.js";
import type { Logger } from "../io/logger.js";

/**
 * The per-chain indexing engine. One instance runs per chain. It is the
 * conductor; all the hard logic (reorg walk, confirmation maths, idempotency) is
 * in the pure modules it calls, so this class stays a readable sequence of
 * steps. Everything it touches (adapter, stores, resolver, publisher) is
 * injected, so the whole loop can be driven by fakes in a test.
 *
 * One tick:
 *   1. read tip; bound the work to [cursor, tip - tipLag]
 *   2. for each height: reorg-check -> (rewind | ingest) -> detect deposits
 *   3. advance pending deposits that have crossed finality -> emit confirmed
 *
 * Steps 2 and 3 are deliberately separate: detection is keyed off NEW blocks,
 * confirmation is keyed off the tip MOVING, and a deposit can confirm in a tick
 * where its own block isn't (re)processed.
 */
export class ChainIndexer {
  private history!: BlockHistory;

  constructor(
    private readonly cfg: ChainConfig,
    private readonly adapter: ChainAdapter,
    private readonly cursor: CursorStore,
    private readonly resolver: CachingWalletResolver,
    private readonly publisher: EventPublisher,
    private readonly pending: PendingDepositStore,
    private readonly log: Logger,
  ) {}

  /** Hydrate persisted reorg history once before the first tick. */
  async init(): Promise<void> {
    this.history = await this.cursor.loadHistory();
  }

  async tick(): Promise<void> {
    const tip = await this.adapter.getTipNumber();
    const safeTip = tip - this.cfg.tipLag;
    // On a cold start, begin a safe distance behind the tip rather than from
    // genesis: we only care about deposits going forward, and starting at
    // tip - requiredConfirmations means even the first blocks have a meaningful
    // confirmation count immediately.
    const start = await this.cursor.getCursor(Math.max(0, safeTip - this.cfg.requiredConfirmations));

    for (let height = start; height <= safeTip; height++) {
      const block = await this.adapter.getBlock(height);
      const reorged = await this.handleReorg(block);
      if (reorged !== null) {
        // Rewound: restart the loop from the common ancestor + 1 on next tick.
        await this.cursor.setCursor(reorged + 1);
        return;
      }
      await this.ingest(block);
      await this.cursor.setCursor(height + 1);
    }

    await this.advanceConfirmations(safeTip);
  }

  /**
   * Reorg check for a freshly-fetched block. Returns the common-ancestor height
   * if a reorg was handled (caller rewinds), or null for normal extension/gap.
   */
  private async handleReorg(block: IndexedBlock): Promise<number | null> {
    const check = await detectReorg(block.header, this.history, (h) => this.adapter.getHeaderByHash(h));
    if (check.kind !== "reorg") return null;

    const r = check.result;
    this.log.warn("reorg detected", {
      chain: this.cfg.chain,
      depth: r.depth,
      ancestor: r.commonAncestorNumber,
      newTip: r.newTipNumber,
      orphanedTxs: r.orphanedTxHashes.length,
      beyondBuffer: r.beyondBuffer,
    });

    // Rewind durable state to the common ancestor: history, the cursor (by the
    // caller), and any pending deposits that lived in orphaned blocks. Those
    // deposits are NOT failed here — they may simply re-appear on the new branch,
    // and the orchestrator reconciles using the reorg event's orphaned tx list.
    this.history.rewindTo(r.commonAncestorNumber);
    await this.cursor.truncateHistoryAbove(r.commonAncestorNumber);
    await this.pending.removeAbove(r.commonAncestorNumber);

    await this.publisher.reorgDetected(
      {
        chain: this.cfg.chain,
        depth: r.depth,
        newTipHash: r.newTipHash,
        newTipNumber: r.newTipNumber,
        orphanedTxHashes: [...r.orphanedTxHashes],
      },
      {
        idempotencyKey: reorgKey(this.cfg.chain, r.newTipHash, r.depth),
        traceId: ulid(),
        occurredAt: new Date().toISOString(),
      },
    );
    return r.commonAncestorNumber;
  }

  /** Record a canonical block in history and emit `detected` for our deposits. */
  private async ingest(block: IndexedBlock): Promise<void> {
    const rec: BlockRecord = {
      number: block.header.number,
      hash: block.header.hash,
      parentHash: block.header.parentHash,
      txHashes: block.txHashes,
    };
    this.history.record(rec);
    await this.cursor.appendHistory(rec);

    for (const credit of block.credits) {
      const owner = await this.resolver.resolve(this.cfg.chain, credit.toAddress);
      if (owner === null) continue; // not ours — the common case, cached negative
      // Only credit the asset the address was derived for. A USDC transfer to an
      // ETH-only forwarder, for instance, is ignored at attribution time.
      if (owner.asset !== credit.asset) continue;

      const idemKey = depositKey(this.cfg.chain, credit, "detected");
      if (await this.pending.has(idemKey)) continue; // already detected (replay)

      const traceId = ulid();
      const occurredAt = new Date().toISOString();
      const confirmations = 1; // just appeared in this block

      await this.publisher.depositDetected(
        {
          chain: this.cfg.chain,
          txHash: credit.txHash,
          blockNumber: block.header.number,
          blockHash: block.header.hash,
          ...(credit.kind === "logIndex" ? { logIndex: credit.position } : {}),
          ...(credit.kind === "vout" ? { vout: credit.position } : {}),
          userId: owner.userId,
          address: credit.toAddress,
          amount: credit.amount,
          confirmations,
          requiredConfirmations: this.cfg.requiredConfirmations,
        },
        { idempotencyKey: idemKey, traceId, occurredAt },
      );

      const p: PendingDeposit = {
        idemKey,
        chain: this.cfg.chain,
        userId: owner.userId,
        address: credit.toAddress,
        txHash: credit.txHash,
        kind: credit.kind,
        position: credit.position,
        blockNumber: block.header.number,
        blockHash: block.header.hash,
        asset: credit.asset,
        amount: credit.amount,
        traceId,
      };
      await this.pending.put(p);
    }
  }

  /** Emit `confirmed` for every pending deposit that has crossed finality. */
  private async advanceConfirmations(tip: number): Promise<void> {
    for (const d of await this.pending.all()) {
      if (!isFinal(d.blockNumber, tip, this.cfg.requiredConfirmations)) continue;
      await this.publisher.depositConfirmed(
        {
          chain: d.chain,
          txHash: d.txHash,
          blockNumber: d.blockNumber,
          blockHash: d.blockHash,
          ...(d.kind === "logIndex" ? { logIndex: d.position } : {}),
          ...(d.kind === "vout" ? { vout: d.position } : {}),
          userId: d.userId,
          address: d.address,
          amount: d.amount,
        },
        {
          idempotencyKey: depositKey(d.chain, { txHash: d.txHash, position: d.position, kind: d.kind }, "confirmed"),
          traceId: d.traceId,
          occurredAt: new Date().toISOString(),
        },
      );
      await this.pending.remove(d.idemKey);
      this.log.info("deposit confirmed", {
        chain: d.chain,
        userId: d.userId,
        txHash: d.txHash,
        confirmations: confirmationsOf(d.blockNumber, tip),
      });
    }
  }
}
