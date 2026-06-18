import { describe, it, expect } from "vitest";
import { makeHarness, signReq } from "./harness.js";
import { SigningError } from "../src/core/errors.js";

describe("fail-safe: global kill-switch", () => {
  it("halts ALL signing while engaged, regardless of policy", async () => {
    const { service } = makeHarness();
    await service.engageKillSwitch("suspected key compromise");

    let reason = "";
    try {
      await service.sign(signReq());
    } catch (err) {
      reason = err instanceof SigningError ? err.reason : "OTHER";
    }
    expect(reason).toBe("KILL_SWITCH_ENGAGED");
  });

  it("also blocks the approval intake path while engaged", async () => {
    const { service } = makeHarness();
    await service.engageKillSwitch("incident");
    await expect(service.requestApproval(signReq({ tier: "warm" }))).rejects.toMatchObject({
      reason: "KILL_SWITCH_ENGAGED",
      status: "ABORTED",
    });
  });

  it("resumes signing once reset", async () => {
    const { service } = makeHarness();
    await service.engageKillSwitch("incident");
    await service.resetKillSwitch();
    const resp = await service.sign(signReq());
    expect(resp.signatures).toHaveLength(1);
  });
});
