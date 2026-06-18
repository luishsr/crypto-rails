import { describe, it, expect } from "vitest";
import { makeHarness, signReq, ETH, ETH_FRAC } from "./harness.js";
import { SigningError } from "../src/core/errors.js";

async function reasonOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "NO_ERROR";
  } catch (err) {
    if (err instanceof SigningError) return err.reason;
    throw err;
  }
}

describe("policy: per-tx cap", () => {
  it("rejects an amount above the per-tx cap with a precise reason", async () => {
    const { service } = makeHarness(); // ETH:hot per-tx cap = 5 ETH
    await expect(reasonOf(service.sign(signReq({ amountMinor: ETH(6) })))).resolves.toBe(
      "PER_TX_CAP_EXCEEDED",
    );
  });

  it("allows an amount at/under the cap", async () => {
    const { service } = makeHarness();
    const resp = await service.sign(signReq({ amountMinor: ETH(4) }));
    expect(resp.signatures).toHaveLength(1);
    expect(resp.approvalId).not.toBe("");
  });
});

describe("policy: destination allowlist", () => {
  const policies = {
    "ETH:hot": {
      asset: "ETH",
      tier: "hot" as const,
      maxPerTxMinor: ETH(5),
      maxDailyMinor: ETH(10),
      requiredApprovals: 0,
      destinationAllowlist: ["0xTREASURYCOLD"],
      requireAllowlist: true,
    },
  };

  it("rejects a destination not on the allowlist", async () => {
    const { service } = makeHarness({ policies });
    await expect(
      reasonOf(service.sign(signReq({ toAddress: "0xAttacker" }))),
    ).resolves.toBe("DESTINATION_NOT_ALLOWLISTED");
  });

  it("allows an allowlisted destination (case-insensitive)", async () => {
    const { service } = makeHarness({ policies });
    const resp = await service.sign(signReq({ toAddress: "0xtreasurycold" }));
    expect(resp.signatures).toHaveLength(1);
  });
});

describe("policy: gas-spike guard", () => {
  it("rejects when the authorised max fee exceeds the platform ceiling", async () => {
    const { service } = makeHarness({ gasCeiling: { ETH: ETH_FRAC(1n, 10n) } }); // ceiling 0.1 ETH
    await expect(
      reasonOf(service.sign(signReq({ maxFeeMinor: ETH_FRAC(5n, 10n) }))), // 0.5 ETH fee
    ).resolves.toBe("GAS_SPIKE");
  });
});

describe("policy: fat-finger guard", () => {
  it("rejects an absurd absolute amount (the 'extra 18 zeros' bug)", async () => {
    const { service } = makeHarness({ fatFinger: { absoluteMaxMinor: ETH(1) } });
    await expect(reasonOf(service.sign(signReq({ amountMinor: ETH(3) })))).resolves.toBe(
      "FAT_FINGER_ABSURD_BOUND",
    );
  });

  it("rejects a statistical outlier vs the user's own history", async () => {
    const { service, history } = makeHarness();
    // Seed five ~0.2 ETH withdrawals → median 0.2 ETH, outlier threshold 2 ETH.
    for (let i = 0; i < 5; i++) await history.record("user-1", "ETH", ETH_FRAC(2n, 10n));
    await expect(reasonOf(service.sign(signReq({ amountMinor: ETH(4) })))).resolves.toBe(
      "FAT_FINGER_OUTLIER",
    );
  });

  it("does not trip the outlier check before enough samples exist", async () => {
    const { service, history } = makeHarness();
    await history.record("user-1", "ETH", ETH_FRAC(2n, 10n)); // only one sample
    const resp = await service.sign(signReq({ amountMinor: ETH(4) }));
    expect(resp.signatures).toHaveLength(1);
  });
});
