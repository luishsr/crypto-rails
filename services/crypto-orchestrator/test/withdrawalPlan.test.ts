import { describe, it, expect } from "vitest";
import { nextAction, chooseTier } from "../src/core/withdrawalPlan.js";
import type { SagaState, WithdrawalStatus } from "../src/core/sagaState.js";
import { eth } from "./fakes.js";

function stateWith(status: WithdrawalStatus, extra: Partial<SagaState> = {}): SagaState {
  return {
    withdrawalId: "wd",
    userId: "u",
    chain: "ethereum",
    family: "evm",
    asset: "ETH",
    toAddress: "0x",
    amount: eth("1"),
    maxNetworkFee: eth("1"),
    userAccountId: "acct",
    tier: "hot",
    traceId: "t",
    status,
    revision: 0,
    updatedAt: "2026-06-16T00:00:00.000Z",
    ...extra,
  };
}

describe("nextAction — the pure saga plan", () => {
  it("maps each persisted status to its next step", () => {
    expect(nextAction(stateWith("requested")).kind).toBe("reserve");
    expect(nextAction(stateWith("reserved")).kind).toBe("sign");
    expect(nextAction(stateWith("signed")).kind).toBe("broadcast");
    expect(nextAction(stateWith("broadcast")).kind).toBe("await_confirmation");
    expect(nextAction(stateWith("confirmed")).kind).toBe("terminal");
    expect(nextAction(stateWith("released")).kind).toBe("terminal");
    expect(nextAction(stateWith("failed")).kind).toBe("terminal");
  });

  it("awaiting_approval parks until the grant flips approvalGranted", () => {
    expect(nextAction(stateWith("awaiting_approval")).kind).toBe("await_approval");
    expect(nextAction(stateWith("awaiting_approval", { approvalGranted: true })).kind).toBe("sign");
  });
});

describe("chooseTier — custody tier from amount (>= boundary escalates)", () => {
  const t = { warmAtOrAbove: eth("1000000000000000000"), coldAtOrAbove: eth("10000000000000000000") };

  it("small amounts are HOT", () => {
    expect(chooseTier(eth("500000000000000000"), t)).toBe("hot"); // 0.5 ETH
  });
  it("at the WARM boundary it escalates to WARM", () => {
    expect(chooseTier(eth("1000000000000000000"), t)).toBe("warm"); // exactly 1 ETH
    expect(chooseTier(eth("5000000000000000000"), t)).toBe("warm"); // 5 ETH
  });
  it("at the COLD boundary it escalates to COLD", () => {
    expect(chooseTier(eth("10000000000000000000"), t)).toBe("cold"); // exactly 10 ETH
    expect(chooseTier(eth("20000000000000000000"), t)).toBe("cold"); // 20 ETH
  });
});
