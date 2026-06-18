import { describe, it, expect } from "vitest";
import { makeHarness, signReq, ETH } from "./harness.js";
import { SigningError } from "../src/core/errors.js";

describe("async approval workflow (dual-control quorum)", () => {
  it("WARM Sign does not sign synchronously: it rejects with an approval_id", async () => {
    const { service } = makeHarness();
    try {
      await service.sign(signReq({ tier: "warm", amountMinor: ETH(4) }));
      throw new Error("expected rejection");
    } catch (err) {
      expect(err).toBeInstanceOf(SigningError);
      const e = err as SigningError;
      expect(e.status).toBe("FAILED_PRECONDITION");
      expect(e.reason).toBe("APPROVAL_REQUIRED");
      expect(typeof e.details.approvalId).toBe("string");
    }
  });

  it("reaches quorum only with DISTINCT operators, then completes + emits the event", async () => {
    const { service, publisher } = makeHarness();
    const ref = await service.requestApproval(signReq({ idempotencyKey: "w-1", tier: "warm", amountMinor: ETH(4) }));

    // Same operator twice cannot reach a 2-of-N quorum.
    let r = await service.approve(ref.approvalId, "ops-alice");
    expect(r.granted).toBe(false);
    r = await service.approve(ref.approvalId, "ops-alice");
    expect(r.granted).toBe(false);

    // A second DISTINCT operator reaches quorum and completes the signature.
    r = await service.approve(ref.approvalId, "ops-bob");
    expect(r.granted).toBe(true);
    expect(r.approvers).toEqual(["ops-alice", "ops-bob"]);
    expect(r.signatures).toHaveLength(1);

    // The signing.approval.granted fact is published for the orchestrator + audit.
    expect(publisher.published).toHaveLength(1);
    const ev = publisher.published[0]!;
    expect(ev.topic).toBe("signing.approval.granted");
    expect(ev.event.payload.approvers).toEqual(["ops-alice", "ops-bob"]);
    expect(ev.event.payload.tier).toBe("warm");
  });

  it("rejects sign-off from an operator who is not on the authorised panel", async () => {
    const { service } = makeHarness();
    const ref = await service.requestApproval(signReq({ idempotencyKey: "w-2", tier: "warm", amountMinor: ETH(4) }));
    await expect(service.approve(ref.approvalId, "ops-mallory")).rejects.toMatchObject({
      reason: "UNKNOWN_OPERATOR",
      status: "PERMISSION_DENIED",
    });
  });

  it("after quorum, a Sign replay returns the SAME completed signature", async () => {
    const { service } = makeHarness();
    const req = signReq({ idempotencyKey: "w-3", tier: "warm", amountMinor: ETH(4) });
    const ref = await service.requestApproval(req);
    await service.approve(ref.approvalId, "ops-alice");
    const granted = await service.approve(ref.approvalId, "ops-bob");

    const replay = await service.sign(req);
    expect(replay.approvalId).toBe(ref.approvalId);
    expect(replay.signatures[0]!.r).toEqual(granted.signatures![0]!.r);
    expect(replay.signatures[0]!.s).toEqual(granted.signatures![0]!.s);
  });

  it("writes an append-only audit trail of the whole ceremony", async () => {
    const { service } = makeHarness();
    const ref = await service.requestApproval(signReq({ idempotencyKey: "w-4", tier: "warm", amountMinor: ETH(4) }));
    await service.approve(ref.approvalId, "ops-alice");
    await service.approve(ref.approvalId, "ops-bob");

    const kinds = service.auditTrail().map((e) => e.kind);
    expect(kinds).toContain("queued");
    expect(kinds).toContain("approved");
    expect(kinds).toContain("granted");
  });
});
