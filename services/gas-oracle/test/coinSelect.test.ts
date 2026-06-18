import { describe, it, expect } from "vitest";
import { selectCoins, type CoinSelectParams, type Utxo } from "../src/core/coinSelect.js";

// P2WPKH-ish sizes; feeRate 1 sat/vByte keeps the arithmetic easy to follow:
//   feeFor(nIn, nOut) = nIn*68 + nOut*31 + 11
const SIZES = { inputVBytes: 68, outputVBytes: 31, overheadVBytes: 11 };

function params(over: Partial<CoinSelectParams> & { utxos: Utxo[]; targetValue: bigint }): CoinSelectParams {
  return {
    feeRate: 1n,
    sizes: SIZES,
    dustThreshold: 546n,
    ...over,
  };
}

const utxo = (value: bigint, id = "tx"): Utxo => ({ txid: id, vout: 0, value });

describe("selectCoins — branch-and-bound exact (changeless) match", () => {
  it("picks a single coin that lands in the no-change window", () => {
    // feeFor(1,1) = 110; a 10,110 coin pays exactly 10,000 + 110 with no change.
    const r = selectCoins(params({ utxos: [utxo(10110n)], targetValue: 10000n }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.selection.strategy).toBe("bnb");
    expect(r.selection.hasChange).toBe(false);
    expect(r.selection.change).toBe(0n);
    expect(r.selection.fee).toBe(110n);
    expect(r.selection.inputs).toHaveLength(1);
  });

  it("combines multiple coins for a changeless match", () => {
    // feeFor(2,1) = 178; two 5,089 coins = 10,178 = 10,000 + 178, no change.
    const r = selectCoins(params({ utxos: [utxo(5089n, "a"), utxo(5089n, "b")], targetValue: 10000n }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.selection.strategy).toBe("bnb");
    expect(r.selection.hasChange).toBe(false);
    expect(r.selection.inputs).toHaveLength(2);
    expect(r.selection.fee).toBe(178n);
  });
});

describe("selectCoins — knapsack fallback with change", () => {
  it("creates a change output when no tight changeless subset exists", () => {
    // feeFor(1,2) = 141; 20,000 − 10,000 − 141 = 9,859 change (> dust).
    const r = selectCoins(params({ utxos: [utxo(20000n)], targetValue: 10000n }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.selection.strategy).toBe("knapsack");
    expect(r.selection.hasChange).toBe(true);
    expect(r.selection.change).toBe(9859n);
    expect(r.selection.fee).toBe(141n);
    expect(r.selection.outputsCount).toBe(2);
  });
});

describe("selectCoins — dust handling", () => {
  it("drops a dust change output and donates it to the fee", () => {
    // 10,241 − 10,000 − feeFor(1,2)=141 = 100 change, which is < 546 dust → dropped.
    const r = selectCoins(params({ utxos: [utxo(10241n)], targetValue: 10000n }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.selection.hasChange).toBe(false);
    expect(r.selection.change).toBe(0n);
    expect(r.selection.fee).toBe(241n); // the 100 dust is absorbed into the fee
    expect(r.selection.outputsCount).toBe(1);
  });
});

describe("selectCoins — insufficient funds", () => {
  it("fails when no combination covers target + fee", () => {
    const r = selectCoins(params({ utxos: [utxo(5000n)], targetValue: 10000n }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("insufficient_funds");
  });

  it("ignores uneconomical (negative effective value) coins", () => {
    // A 50-sat coin costs 68 sat to spend — its effective value is negative, so it
    // can never contribute; with only dust coins the selection is insufficient.
    const r = selectCoins(params({ utxos: [utxo(50n), utxo(40n)], targetValue: 10000n }));
    expect(r.ok).toBe(false);
  });
});
