import type { BlockHeader } from "./types.js";

/**
 * What we remember about a canonical block, kept in the ring buffer. We retain
 * the tx hashes (not just the block hash) because when a block is orphaned by a
 * reorg we must report *which transactions* fell off the canonical chain so the
 * orchestrator can roll back any pending credits derived from them.
 */
export interface BlockRecord {
  readonly number: number;
  readonly hash: string;
  readonly parentHash: string;
  readonly txHashes: readonly string[];
}

/**
 * A fixed-depth ring buffer of the most recent canonical blocks, keyed by
 * height. It is a PURE in-memory structure (no Redis, no clock) so the reorg
 * algorithm built on top of it is trivially unit-testable; persistence is a
 * separate concern handled by the cursor/history store in the io layer.
 *
 * Invariant: it only ever holds a contiguous run of heights ending at the tip,
 * bounded by `capacity`. Recording height H evicts H-capacity.
 */
export class BlockHistory {
  private readonly byHeight = new Map<number, BlockRecord>();

  constructor(private readonly capacity: number) {
    if (capacity < 1) throw new Error("BlockHistory capacity must be >= 1");
  }

  /** Highest height retained, or undefined when empty (cold start). */
  get tipHeight(): number | undefined {
    let max: number | undefined;
    for (const h of this.byHeight.keys()) if (max === undefined || h > max) max = h;
    return max;
  }

  /** Lowest height retained — the floor below which we can no longer detect reorgs. */
  get floorHeight(): number | undefined {
    let min: number | undefined;
    for (const h of this.byHeight.keys()) if (min === undefined || h < min) min = h;
    return min;
  }

  recordOf(height: number): BlockRecord | undefined {
    return this.byHeight.get(height);
  }

  hashAt(height: number): string | undefined {
    return this.byHeight.get(height)?.hash;
  }

  /** Append a canonical block, evicting anything older than `capacity`. */
  record(rec: BlockRecord): void {
    this.byHeight.set(rec.number, rec);
    const floor = rec.number - this.capacity + 1;
    for (const h of this.byHeight.keys()) if (h < floor) this.byHeight.delete(h);
  }

  /**
   * Drop everything strictly above `height`. Used to rewind history to the
   * common ancestor after a reorg so the re-scan rebuilds the canonical run.
   */
  rewindTo(height: number): void {
    for (const h of this.byHeight.keys()) if (h > height) this.byHeight.delete(h);
  }
}

/** Outcome of comparing an incoming header against our stored history. */
export type ReorgCheck =
  | { readonly kind: "extends" } // parentHash matches stored tip — normal linear growth
  | { readonly kind: "gap" } // we have no stored hash at height-1 (cold start / first block of run)
  | { readonly kind: "reorg"; readonly result: ReorgResult };

export interface ReorgResult {
  /** Height of the last block common to old and new branch — we re-anchor here. */
  readonly commonAncestorNumber: number;
  readonly commonAncestorHash: string;
  /** How many canonical blocks were orphaned (oldTip - ancestor). >= 1. */
  readonly depth: number;
  /** New canonical tip we are switching to. */
  readonly newTipHash: string;
  readonly newTipNumber: number;
  /** Tx hashes from every orphaned block — must be re-evaluated/rolled back. */
  readonly orphanedTxHashes: readonly string[];
  /** True if the fork is deeper than our buffer: we CANNOT prove the ancestor. */
  readonly beyondBuffer: boolean;
}

/**
 * The reorg algorithm. Given a newly-observed header and the canonical history
 * we have stored, decide whether the chain forked under us and, if so, find the
 * common ancestor by walking the *new* branch backwards via parentHash until it
 * intersects a height whose stored canonical hash matches.
 *
 * `getHeaderByHash` is injected (the adapter in prod, a fixture map in tests),
 * which is the whole reason this function is pure and a simulated fork can drive
 * it end-to-end with no chain.
 *
 *   stored:   ... A(n-2) ── B(n-1) ── C(n)            <- our canonical run
 *   new:      ... A(n-2) ── B'(n-1) ── C'(n) ── D'(n+1)
 *                              ^ parentHash of B' is A(n-2): diverges at n-1
 *
 * We start from the new header's parent and walk down: at each height we compare
 * the new-branch block's hash to the stored hash at that height. The first
 * height where they agree is the common ancestor (A at n-2 above). Everything
 * the stored chain had above the ancestor (B, C) is orphaned.
 */
export async function detectReorg(
  incoming: BlockHeader,
  history: BlockHistory,
  getHeaderByHash: (hash: string) => Promise<BlockHeader>,
): Promise<ReorgCheck> {
  const parentHeight = incoming.number - 1;
  const storedParentHash = history.hashAt(parentHeight);
  const storedHereHash = history.hashAt(incoming.number);

  // We already hold this exact block — an idempotent re-observation, not a reorg.
  if (storedHereHash === incoming.hash) return { kind: "extends" };

  // No stored block directly beneath the incoming one: either a cold start or
  // the first block of a fresh contiguous run. We cannot (and need not) detect a
  // reorg here — there is nothing to contradict.
  if (storedParentHash === undefined) return { kind: "gap" };

  // Parent matches our canonical chain at height-1.
  if (storedParentHash === incoming.parentHash) {
    // Fast path: nothing stored at this height yet -> clean linear extension.
    if (storedHereHash === undefined) return { kind: "extends" };
    // A DIFFERENT block already occupies this height though the parent agrees:
    // a 1-block tip replacement (the shallowest possible reorg). The common
    // ancestor is simply the shared parent.
    const oldTip = history.tipHeight ?? incoming.number;
    const orphanedTxHashes: string[] = [];
    for (let h = incoming.number; h <= oldTip; h++) {
      const rec = history.recordOf(h);
      if (rec) orphanedTxHashes.push(...rec.txHashes);
    }
    return {
      kind: "reorg",
      result: {
        commonAncestorNumber: parentHeight,
        commonAncestorHash: storedParentHash,
        depth: oldTip - parentHeight,
        newTipHash: incoming.hash,
        newTipNumber: incoming.number,
        orphanedTxHashes,
        beyondBuffer: false,
      },
    };
  }

  // ---- Divergence. Walk the NEW branch back to the common ancestor. ----
  // `oldTip` is the highest canonical height we held before this reorg; all
  // orphaned blocks live in (ancestor, oldTip]. Using the stored tip (not the
  // incoming number) is important for reorgs that also shorten the chain.
  const oldTip = history.tipHeight ?? parentHeight;
  const floor = history.floorHeight ?? parentHeight;

  // Cursor starts at the new branch's block at `parentHeight` (incoming's parent).
  let cursor: BlockHeader = await getHeaderByHash(incoming.parentHash);

  // Descend the new branch until a height's hash matches our stored canonical
  // hash — that height is the common ancestor.
  while (cursor.number >= floor) {
    const storedHash = history.hashAt(cursor.number);
    if (storedHash === cursor.hash) {
      // Found it: this height exists identically on both branches.
      const ancestorNumber = cursor.number;
      const orphanedTxHashes: string[] = [];
      // Orphaned = every stored block above the ancestor up to the old tip.
      for (let h = ancestorNumber + 1; h <= oldTip; h++) {
        const rec = history.recordOf(h);
        if (rec) orphanedTxHashes.push(...rec.txHashes);
      }
      return {
        kind: "reorg",
        result: {
          commonAncestorNumber: ancestorNumber,
          commonAncestorHash: cursor.hash,
          depth: oldTip - ancestorNumber,
          newTipHash: incoming.hash,
          newTipNumber: incoming.number,
          orphanedTxHashes,
          beyondBuffer: false,
        },
      };
    }
    // This height diverges; descend one block on the NEW branch via parentHash.
    cursor = await getHeaderByHash(cursor.parentHash);
  }

  // We ran off the bottom of the buffer without finding a match: the fork is
  // deeper than `historyDepth`. We surface this as a reorg flagged `beyondBuffer`
  // so the operator is paged — a reorg this deep means blocks we already treated
  // as final may be invalid, which is an incident, not a routine rollback.
  const orphanedTxHashes: string[] = [];
  for (let h = floor; h <= oldTip; h++) {
    const rec = history.recordOf(h);
    if (rec) orphanedTxHashes.push(...rec.txHashes);
  }
  return {
    kind: "reorg",
    result: {
      commonAncestorNumber: floor - 1,
      commonAncestorHash: history.hashAt(floor)?.toString() ?? "",
      depth: oldTip - (floor - 1),
      newTipHash: incoming.hash,
      newTipNumber: incoming.number,
      orphanedTxHashes,
      beyondBuffer: true,
    },
  };
}
