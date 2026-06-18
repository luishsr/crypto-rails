import { describe, it, expect } from "vitest";
import { makeHarness, signReq, ETH } from "./harness.js";
import { SigningError } from "../src/core/errors.js";

describe("policy: daily velocity cap", () => {
  it("accumulates across transactions and rejects the one that breaches the daily cap", async () => {
    // ETH:hot daily cap = 10 ETH; per-tx cap = 5 ETH.
    const { service } = makeHarness();

    await service.sign(signReq({ idempotencyKey: "v1", amountMinor: ETH(4) })); // total 4
    await service.sign(signReq({ idempotencyKey: "v2", amountMinor: ETH(4) })); // total 8

    // 8 + 4 = 12 > 10 → exceeds the daily velocity cap.
    let reason = "";
    try {
      await service.sign(signReq({ idempotencyKey: "v3", amountMinor: ETH(4) }));
    } catch (err) {
      reason = err instanceof SigningError ? err.reason : "OTHER";
    }
    expect(reason).toBe("DAILY_VELOCITY_EXCEEDED");
  });

  it("tracks velocity per (user, asset): a second user is unaffected", async () => {
    const { service } = makeHarness();
    await service.sign(signReq({ idempotencyKey: "u1a", amountMinor: ETH(9), context: { user_id: "user-1" } }));
    // user-2 has its own fresh daily window.
    const resp = await service.sign(
      signReq({ idempotencyKey: "u2a", amountMinor: ETH(4), context: { user_id: "user-2" } }),
    );
    expect(resp.signatures).toHaveLength(1);
  });

  it("does not consume velocity when an earlier guard rejects the request", async () => {
    const { service, velocity } = makeHarness();
    await service.sign(signReq({ idempotencyKey: "ok", amountMinor: ETH(4) }));
    // This one is rejected by the per-tx cap BEFORE any velocity reservation.
    await expect(service.sign(signReq({ idempotencyKey: "rej", amountMinor: ETH(6) }))).rejects.toBeInstanceOf(
      SigningError,
    );
    const total = await velocity.total("user-1", "ETH", "20260616");
    expect(total).toBe(BigInt(ETH(4)));
  });
});
