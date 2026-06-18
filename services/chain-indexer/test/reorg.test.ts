import { describe, it, expect } from "vitest";
import { BlockHistory, detectReorg, type BlockRecord } from "../src/core/reorg.js";
import type { BlockHeader } from "../src/core/types.js";

/**
 * A toy chain for driving the reorg algorithm with no network. Blocks are
 * addressable by hash (the injected getHeaderByHash) and we can fork the chain
 * to produce a competing branch, exactly as a real reorg would.
 */
class FakeChain {
  private readonly byHash = new Map<string, BlockHeader>();

  add(number: number, hash: string, parentHash: string): BlockHeader {
    const h: BlockHeader = { number, hash, parentHash };
    this.byHash.set(hash, h);
    return h;
  }

  getHeaderByHash = async (hash: string): Promise<BlockHeader> => {
    const h = this.byHash.get(hash);
    if (!h) throw new Error(`unknown hash ${hash}`);
    return h;
  };
}

function rec(h: BlockHeader, txHashes: string[] = []): BlockRecord {
  return { number: h.number, hash: h.hash, parentHash: h.parentHash, txHashes };
}

describe("detectReorg", () => {
  it("recognises a linear extension (no reorg)", async () => {
    const chain = new FakeChain();
    const history = new BlockHistory(16);
    const a = chain.add(100, "a100", "a99");
    history.record(rec(a));
    const a101 = chain.add(101, "a101", "a100");

    const check = await detectReorg(a101, history, chain.getHeaderByHash);
    expect(check.kind).toBe("extends");
  });

  it("returns 'gap' when there is no stored parent (cold start)", async () => {
    const chain = new FakeChain();
    const history = new BlockHistory(16);
    const a101 = chain.add(101, "a101", "a100"); // history is empty
    const check = await detectReorg(a101, history, chain.getHeaderByHash);
    expect(check.kind).toBe("gap");
  });

  it("finds the common ancestor of a 2-block fork and reports orphaned txs", async () => {
    const chain = new FakeChain();
    const history = new BlockHistory(16);

    // Canonical run: A(100) - B(101) - C(102), each carrying one tx.
    const a = chain.add(100, "a100", "a99");
    const b = chain.add(101, "b101", "a100");
    const c = chain.add(102, "c102", "b101");
    history.record(rec(a, ["tx-a"]));
    history.record(rec(b, ["tx-b"]));
    history.record(rec(c, ["tx-c"]));

    // Competing branch off the SAME ancestor A(100):
    //   A(100) - B'(101) - C'(102) - D'(103)
    chain.add(101, "b101p", "a100");
    chain.add(102, "c102p", "b101p");
    const dPrime = chain.add(103, "d103p", "c102p");

    const check = await detectReorg(dPrime, history, chain.getHeaderByHash);
    expect(check.kind).toBe("reorg");
    if (check.kind !== "reorg") return;

    const r = check.result;
    expect(r.commonAncestorNumber).toBe(100);
    expect(r.commonAncestorHash).toBe("a100");
    // Old tip was 102; ancestor 100 => 2 blocks (B, C) orphaned.
    expect(r.depth).toBe(2);
    expect(r.newTipNumber).toBe(103);
    expect(r.newTipHash).toBe("d103p");
    expect(r.beyondBuffer).toBe(false);
    // Orphaned txs come from the orphaned canonical blocks B(101) and C(102).
    expect(r.orphanedTxHashes).toEqual(["tx-b", "tx-c"]);
  });

  it("handles a 1-block reorg (same-height replacement)", async () => {
    const chain = new FakeChain();
    const history = new BlockHistory(16);
    const a = chain.add(100, "a100", "a99");
    const b = chain.add(101, "b101", "a100");
    history.record(rec(a, ["tx-a"]));
    history.record(rec(b, ["tx-b"]));

    // B'(101) replaces B(101), both built on A(100).
    const bPrime = chain.add(101, "b101p", "a100");
    const check = await detectReorg(bPrime, history, chain.getHeaderByHash);
    expect(check.kind).toBe("reorg");
    if (check.kind !== "reorg") return;
    expect(check.result.commonAncestorNumber).toBe(100);
    expect(check.result.depth).toBe(1);
    expect(check.result.orphanedTxHashes).toEqual(["tx-b"]);
  });

  it("flags a reorg deeper than the buffer as beyondBuffer", async () => {
    const chain = new FakeChain();
    const history = new BlockHistory(3); // tiny buffer: only 3 heights retained

    // Canonical 100..104, but the buffer only keeps the last 3 (102,103,104).
    let parent = "a99";
    for (let n = 100; n <= 104; n++) {
      const h = chain.add(n, `a${n}`, parent);
      history.record(rec(h, [`tx-${n}`]));
      parent = `a${n}`;
    }

    // A competing branch that diverges all the way back at 101 — below the buffer
    // floor (102). The walk runs off the bottom without finding the ancestor.
    let pParent = "a100"; // forks at 100->101 boundary
    let last: BlockHeader | null = null;
    for (let n = 101; n <= 105; n++) {
      last = chain.add(n, `b${n}`, pParent);
      pParent = `b${n}`;
    }

    const check = await detectReorg(last!, history, chain.getHeaderByHash);
    expect(check.kind).toBe("reorg");
    if (check.kind !== "reorg") return;
    expect(check.result.beyondBuffer).toBe(true);
  });

  it("rewinds history so the buffer reflects the new branch", () => {
    const history = new BlockHistory(16);
    history.record({ number: 100, hash: "a100", parentHash: "a99", txHashes: [] });
    history.record({ number: 101, hash: "b101", parentHash: "a100", txHashes: [] });
    history.record({ number: 102, hash: "c102", parentHash: "b101", txHashes: [] });

    history.rewindTo(100);
    expect(history.tipHeight).toBe(100);
    expect(history.hashAt(101)).toBeUndefined();
    expect(history.hashAt(102)).toBeUndefined();
  });
});
