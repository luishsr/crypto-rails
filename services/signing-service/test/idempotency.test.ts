import { describe, it, expect } from "vitest";
import { randomBytes } from "node:crypto";
import { makeHarness, signReq } from "./harness.js";
import { SigningError } from "../src/core/errors.js";

describe("fail-safe: idempotent replay", () => {
  it("a replay with the same key + payload returns the SAME signature (never re-signs)", async () => {
    const { service } = makeHarness();
    const req = signReq({ idempotencyKey: "saga-X" });
    const first = await service.sign(req);
    const second = await service.sign(req);
    expect(second.approvalId).toBe(first.approvalId);
    expect(second.signatures[0]!.r).toEqual(first.signatures[0]!.r);
    expect(second.signatures[0]!.s).toEqual(first.signatures[0]!.s);
  });

  it("a replay with the same key but a DIFFERENT transaction is refused (anti-replay)", async () => {
    const { service } = makeHarness();
    await service.sign(signReq({ idempotencyKey: "saga-Y", toAddress: "0xoriginal" }));
    // Same saga id, different destination → must NOT be re-signed at new terms.
    await expect(
      service.sign(signReq({ idempotencyKey: "saga-Y", toAddress: "0xattacker" })),
    ).rejects.toMatchObject({ reason: "REPLAY_PAYLOAD_MISMATCH", status: "ALREADY_EXISTS" });
  });

  it("the same sighash cannot be authorised under two different keys (nonce reuse)", async () => {
    const { service } = makeHarness();
    const sighash = Uint8Array.from(randomBytes(32));
    await service.sign(signReq({ idempotencyKey: "k1", sighashes: [sighash] }));
    let reason = "";
    try {
      await service.sign(signReq({ idempotencyKey: "k2", sighashes: [sighash] }));
    } catch (err) {
      reason = err instanceof SigningError ? err.reason : "OTHER";
    }
    expect(reason).toBe("REPLAY_SIGHASH_REUSE");
  });
});
