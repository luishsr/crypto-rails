import { describe, it, expect } from "vitest";
import { DepositSaga } from "../src/core/depositSaga.js";
import { DeterministicAccountResolver } from "../src/core/accountResolver.js";
import { InMemoryPendingCreditStore } from "../src/io/pendingCreditStore.js";
import { nullLogger } from "../src/io/logger.js";
import { FakeLedger, eth } from "./fakes.js";

function wire() {
  const ledger = new FakeLedger();
  const pending = new InMemoryPendingCreditStore();
  const saga = new DepositSaga(ledger, new DeterministicAccountResolver(), pending, nullLogger);
  return { ledger, pending, saga };
}

const detected = {
  chain: "ethereum",
  txHash: "0xabc",
  blockNumber: 100,
  blockHash: "0xblock",
  logIndex: 3,
  userId: "u-1",
  address: "0xdeposit",
  amount: eth("1000000000000000000"), // 1 ETH
  confirmations: 1,
  requiredConfirmations: 12,
};

describe("DepositSaga — detected", () => {
  it("credits the user's pending bucket from the hot pool, double-entry balanced", async () => {
    const w = wire();
    await w.saga.onDetected(detected);

    expect(w.ledger.uniquePosts).toBe(1);
    const post = w.ledger.posts[0];
    expect(post?.postings).toEqual([
      { accountId: "sys:HOT:ETH", amount: eth("-1000000000000000000") },
      { accountId: "pending:acct:u-1:ETH", amount: eth("1000000000000000000") },
    ]);
    // A reversal record is kept in case the block is later orphaned.
    expect((await w.pending.getByTx("ethereum", "0xabc")).length).toBe(1);
  });

  it("is idempotent under redelivery (ledger dedupes on the credit key)", async () => {
    const w = wire();
    await w.saga.onDetected(detected);
    await w.saga.onDetected(detected); // at-least-once replay
    expect(w.ledger.posts.length).toBe(2); // both calls reached the ledger
    expect(w.ledger.uniquePosts).toBe(1); // ...but only one distinct posting took effect
    expect((await w.pending.getByTx("ethereum", "0xabc")).length).toBe(1);
  });
});

describe("DepositSaga — confirmed", () => {
  it("sweeps the pending credit into spendable balance and drops the reversal record", async () => {
    const w = wire();
    await w.saga.onDetected(detected);
    await w.saga.onConfirmed({
      chain: "ethereum",
      txHash: "0xabc",
      blockNumber: 100,
      blockHash: "0xblock",
      logIndex: 3,
      userId: "u-1",
      address: "0xdeposit",
      amount: eth("1000000000000000000"),
    });

    const sweep = w.ledger.posts[1];
    expect(sweep?.postings).toEqual([
      { accountId: "pending:acct:u-1:ETH", amount: eth("-1000000000000000000") },
      { accountId: "acct:u-1:ETH", amount: eth("1000000000000000000") },
    ]);
    // Confirmed → final → no longer reversible on reorg.
    expect((await w.pending.getByTx("ethereum", "0xabc")).length).toBe(0);
  });
});

describe("DepositSaga — reorg", () => {
  it("reverses an orphaned, still-pending credit back to the hot pool", async () => {
    const w = wire();
    await w.saga.onDetected(detected);
    await w.saga.onReorg({
      chain: "ethereum",
      depth: 2,
      newTipHash: "0xnewtip",
      newTipNumber: 99,
      orphanedTxHashes: ["0xabc"],
    });

    const reversal = w.ledger.posts[1];
    expect(reversal?.postings).toEqual([
      { accountId: "pending:acct:u-1:ETH", amount: eth("-1000000000000000000") },
      { accountId: "sys:HOT:ETH", amount: eth("1000000000000000000") },
    ]);
    expect((await w.pending.getByTx("ethereum", "0xabc")).length).toBe(0);
  });

  it("does not reverse a deposit that already confirmed (below the reorg horizon)", async () => {
    const w = wire();
    await w.saga.onDetected(detected);
    await w.saga.onConfirmed({
      chain: "ethereum",
      txHash: "0xabc",
      blockNumber: 100,
      blockHash: "0xblock",
      logIndex: 3,
      userId: "u-1",
      address: "0xdeposit",
      amount: eth("1000000000000000000"),
    });
    const before = w.ledger.posts.length;
    await w.saga.onReorg({
      chain: "ethereum",
      depth: 2,
      newTipHash: "0xnewtip",
      newTipNumber: 99,
      orphanedTxHashes: ["0xabc"],
    });
    expect(w.ledger.posts.length).toBe(before); // nothing to reverse
  });
});
