import { describe, it, expect } from "vitest";
import { WithdrawalSaga, type WithdrawalSagaDeps } from "../src/core/withdrawalSaga.js";
import { InMemorySagaStore } from "../src/io/sagaStore.js";
import { StaticTierPolicy } from "../src/core/tierPolicy.js";
import { DeterministicAccountResolver } from "../src/core/accountResolver.js";
import { nullLogger } from "../src/io/logger.js";
import {
  FakeLedger,
  FakeSigning,
  FakeGas,
  FakeBroadcaster,
  FakeEmitter,
  FakeTxBuilder,
  fixedClock,
  eth,
  type FakeSigningOpts,
} from "./fakes.js";

// ETH thresholds: WARM at 1 ETH, COLD at 10 ETH.
const tierPolicy = new StaticTierPolicy({
  ETH: { warmAtOrAbove: "1000000000000000000", coldAtOrAbove: "10000000000000000000" },
});

interface Wiring {
  ledger: FakeLedger;
  signing: FakeSigning;
  gas: FakeGas;
  broadcaster: FakeBroadcaster;
  emitter: FakeEmitter;
  store: InMemorySagaStore;
  saga: WithdrawalSaga;
}

function wire(over: {
  feeUnits?: string;
  signing?: FakeSigningOpts;
  broadcastThrows?: boolean;
} = {}): Wiring {
  const ledger = new FakeLedger();
  const signing = new FakeSigning(over.signing);
  const gas = new FakeGas(eth(over.feeUnits ?? "1000000000000000")); // default 0.001 ETH
  const broadcaster = new FakeBroadcaster({ throws: over.broadcastThrows ?? false });
  const emitter = new FakeEmitter();
  const store = new InMemorySagaStore();

  const deps: WithdrawalSagaDeps = {
    ledger,
    signing,
    gas,
    broadcaster,
    txBuilder: new FakeTxBuilder(),
    resolver: new DeterministicAccountResolver(),
    store,
    emitter,
    tierPolicy,
    log: nullLogger,
    clock: fixedClock,
  };
  return { ledger, signing, gas, broadcaster, emitter, store, saga: new WithdrawalSaga(deps) };
}

// 0.1 ETH withdrawal, 0.01 ETH max fee → HOT tier, fee within ceiling.
function requested(amount = "100000000000000000", maxFee = "10000000000000000") {
  return {
    withdrawalId: "wd-1",
    userId: "u-1",
    chain: "ethereum",
    asset: "ETH",
    toAddress: "0xrecipient",
    amount: eth(amount),
    maxNetworkFee: eth(maxFee),
  };
}

describe("WithdrawalSaga — happy path (HOT tier)", () => {
  it("reserves → signs → broadcasts → emits, then commits on confirmation", async () => {
    const w = wire();
    await w.saga.onRequested(requested(), "trace-1");

    expect(w.ledger.uniqueReserves).toBe(1);
    expect(w.signing.signs.length).toBe(1);
    expect(w.signing.approvals.length).toBe(0); // HOT: no human approval
    expect(w.broadcaster.calls.length).toBe(1);
    expect(w.emitter.broadcasts.length).toBe(1);

    const mid = await w.store.load("wd-1");
    expect(mid?.status).toBe("broadcast");
    expect(mid?.reservationId).toBeDefined();
    expect(mid?.txHash).toBe("0xdeadbeef");

    await w.saga.onConfirmed({
      withdrawalId: "wd-1",
      userId: "u-1",
      chain: "ethereum",
      asset: "ETH",
      toAddress: "0xrecipient",
      amount: eth("100000000000000000"),
      txHash: "0xdeadbeef",
      actualNetworkFee: eth("900000000000000"),
    });

    expect(w.ledger.commits.length).toBe(1);
    expect(w.ledger.commits[0]?.settlementReference).toBe("0xdeadbeef");
    const done = await w.store.load("wd-1");
    expect(done?.status).toBe("confirmed");
  });
});

describe("WithdrawalSaga — at-least-once redelivery is idempotent", () => {
  it("a duplicate withdrawal.requested does NOT double-reserve / double-sign / double-send", async () => {
    const w = wire();
    await w.saga.onRequested(requested(), "trace-1");
    await w.saga.onRequested(requested(), "trace-1"); // redelivery of the same fact

    // Every side effect happened exactly once; the second delivery resumed the
    // already-broadcast saga and did nothing.
    expect(w.ledger.reserves.length).toBe(1);
    expect(w.signing.signs.length).toBe(1);
    expect(w.broadcaster.calls.length).toBe(1);
    expect(w.emitter.broadcasts.length).toBe(1);

    const s = await w.store.load("wd-1");
    expect(s?.status).toBe("broadcast");
  });

  it("a duplicate withdrawal.confirmed commits only once", async () => {
    const w = wire();
    await w.saga.onRequested(requested(), "trace-1");
    const confirmed = {
      withdrawalId: "wd-1",
      userId: "u-1",
      chain: "ethereum",
      asset: "ETH",
      toAddress: "0xrecipient",
      amount: eth("100000000000000000"),
      txHash: "0xdeadbeef",
      actualNetworkFee: eth("900000000000000"),
    };
    await w.saga.onConfirmed(confirmed);
    await w.saga.onConfirmed(confirmed); // redelivery
    expect(w.ledger.commits.length).toBe(1);
  });
});

describe("WithdrawalSaga — compensation", () => {
  it("releases the reservation when the broadcast is refused by the node", async () => {
    const w = wire({ broadcastThrows: true });
    await w.saga.onRequested(requested(), "trace-1");

    expect(w.ledger.reserves.length).toBe(1);
    expect(w.ledger.releases.length).toBe(1); // funds handed back
    expect(w.ledger.commits.length).toBe(0); // never settled
    expect(w.emitter.faileds.length).toBe(1);
    expect(w.emitter.faileds[0]?.payload.reason).toBe("dropped");

    const s = await w.store.load("wd-1");
    expect(s?.status).toBe("released");
  });

  it("releases when the signer hard-rejects on policy", async () => {
    const w = wire({ signing: { signError: new Error("per-tx cap exceeded") } });
    await w.saga.onRequested(requested(), "trace-1");

    expect(w.broadcaster.calls.length).toBe(0);
    expect(w.ledger.releases.length).toBe(1);
    expect(w.emitter.faileds[0]?.payload.reason).toBe("policy_rejected");
    expect((await w.store.load("wd-1"))?.status).toBe("released");
  });

  it("refuses and releases when the gas estimate exceeds the authorised max fee", async () => {
    // fee 0.1 ETH > maxNetworkFee 0.01 ETH → gas-spike rejection.
    const w = wire({ feeUnits: "100000000000000000" });
    await w.saga.onRequested(requested(), "trace-1");

    expect(w.signing.signs.length).toBe(0);
    expect(w.ledger.releases.length).toBe(1);
    expect(w.emitter.faileds[0]?.payload.reason).toBe("policy_rejected");
    expect((await w.store.load("wd-1"))?.status).toBe("released");
  });
});

describe("WithdrawalSaga — async approval path (WARM/COLD)", () => {
  it("parks on RequestApproval, then signs + broadcasts after signing.approval.granted", async () => {
    const w = wire();
    // 20 ETH → COLD tier (>= 10 ETH); max fee 1 ETH so the 0.001 ETH estimate fits.
    await w.saga.onRequested(requested("20000000000000000000", "1000000000000000000"), "trace-1");

    expect(w.signing.approvals.length).toBe(1);
    expect(w.signing.signs.length).toBe(0); // not signed until approved
    expect(w.broadcaster.calls.length).toBe(0);
    const parked = await w.store.load("wd-1");
    expect(parked?.status).toBe("awaiting_approval");
    expect(parked?.approvalId).toBe("apr-async");

    await w.saga.onApprovalGranted({
      approvalId: "apr-async",
      withdrawalId: "wd-1",
      tier: "cold",
      approvers: ["op-1", "op-2"],
    });

    expect(w.signing.signs.length).toBe(1);
    expect(w.broadcaster.calls.length).toBe(1);
    expect((await w.store.load("wd-1"))?.status).toBe("broadcast");
  });

  it("ignores a duplicate approval.granted once already broadcast", async () => {
    const w = wire();
    await w.saga.onRequested(requested("20000000000000000000", "1000000000000000000"), "trace-1");
    const grant = {
      approvalId: "apr-async",
      withdrawalId: "wd-1",
      tier: "cold" as const,
      approvers: ["op-1", "op-2"],
    };
    await w.saga.onApprovalGranted(grant);
    await w.saga.onApprovalGranted(grant); // redelivery
    expect(w.signing.signs.length).toBe(1);
    expect(w.broadcaster.calls.length).toBe(1);
  });
});
