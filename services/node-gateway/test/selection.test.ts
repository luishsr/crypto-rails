import { describe, it, expect } from "vitest";
import { selectEndpoint, rankCandidates, scoreOf, type Candidate } from "../src/core/selection.js";
import { CircuitBreaker } from "../src/core/circuitBreaker.js";
import { quarantineOutliers, consensusHeight } from "../src/core/consistency.js";
import { ProviderTier } from "../src/core/types.js";

function cand(p: Partial<Candidate> & Pick<Candidate, "id" | "tier">): Candidate {
  return {
    available: true,
    quarantined: false,
    latencyMs: 50,
    errorRate: 0,
    ...p,
  };
}

describe("selectEndpoint — failover policy", () => {
  it("prefers a healthy self-hosted endpoint over managed (tier order wins)", () => {
    const chosen = selectEndpoint([
      cand({ id: "self", tier: ProviderTier.SelfHosted, latencyMs: 80 }),
      cand({ id: "managed", tier: ProviderTier.Managed, latencyMs: 10 }), // faster but higher tier
    ]);
    expect(chosen?.id).toBe("self");
  });

  it("fails over to the managed tier when all self-hosted are unavailable", () => {
    const chosen = selectEndpoint([
      cand({ id: "self-1", tier: ProviderTier.SelfHosted, available: false }),
      cand({ id: "self-2", tier: ProviderTier.SelfHosted, quarantined: true }),
      cand({ id: "managed", tier: ProviderTier.Managed }),
    ]);
    expect(chosen?.id).toBe("managed");
  });

  it("within a tier, picks the lowest latency+error score", () => {
    const chosen = selectEndpoint([
      cand({ id: "a", tier: ProviderTier.SelfHosted, latencyMs: 30, errorRate: 0.5 }), // 30 + 500 = 530
      cand({ id: "b", tier: ProviderTier.SelfHosted, latencyMs: 120, errorRate: 0 }), // 120
    ]);
    expect(chosen?.id).toBe("b");
  });

  it("returns null when every endpoint is unusable (caller -> 503)", () => {
    const chosen = selectEndpoint([
      cand({ id: "a", tier: ProviderTier.SelfHosted, available: false }),
      cand({ id: "b", tier: ProviderTier.Managed, quarantined: true }),
    ]);
    expect(chosen).toBeNull();
  });

  it("is deterministic on ties (breaks by id)", () => {
    const chosen = selectEndpoint([
      cand({ id: "z", tier: ProviderTier.SelfHosted, latencyMs: 50 }),
      cand({ id: "a", tier: ProviderTier.SelfHosted, latencyMs: 50 }),
    ]);
    expect(chosen?.id).toBe("a");
  });
});

describe("rankCandidates — hedge ordering", () => {
  it("orders self-hosted before managed, best score first, excludes unusable", () => {
    const ranked = rankCandidates([
      cand({ id: "managed", tier: ProviderTier.Managed, latencyMs: 5 }),
      cand({ id: "self-fast", tier: ProviderTier.SelfHosted, latencyMs: 40 }),
      cand({ id: "self-slow", tier: ProviderTier.SelfHosted, latencyMs: 90 }),
      cand({ id: "dead", tier: ProviderTier.SelfHosted, available: false }),
    ]);
    expect(ranked.map((c) => c.id)).toEqual(["self-fast", "self-slow", "managed"]);
  });
});

describe("scoreOf", () => {
  it("penalises error rate as effective added latency", () => {
    expect(scoreOf(100, 0)).toBe(100);
    expect(scoreOf(100, 0.5)).toBe(600); // +500ms for 50% errors
  });
});

describe("CircuitBreaker — removes an endpoint from selection when tripped", () => {
  it("opens after the failure threshold and rejects until openMs elapses", () => {
    const b = new CircuitBreaker({ failureThreshold: 3, openMs: 1000, halfOpenMaxProbes: 1 });
    let t = 0;
    expect(b.canRequest(t)).toBe(true);
    b.onFailure(t);
    b.onFailure(t);
    expect(b.current).toBe("closed");
    b.onFailure(t); // third consecutive failure trips it
    expect(b.current).toBe("open");
    expect(b.canRequest(t)).toBe(false); // -> available=false -> excluded from selection

    // Still open just before the window expires.
    expect(b.canRequest((t += 999))).toBe(false);
    // After openMs it transitions to half-open and allows ONE probe.
    expect(b.canRequest((t += 1))).toBe(true);
    expect(b.current).toBe("half_open");
    expect(b.canRequest(t)).toBe(false); // second concurrent probe blocked
  });

  it("a successful half-open probe closes the breaker", () => {
    const b = new CircuitBreaker({ failureThreshold: 1, openMs: 100, halfOpenMaxProbes: 1 });
    b.onFailure(0);
    expect(b.current).toBe("open");
    expect(b.canRequest(100)).toBe(true); // half-open probe
    b.onSuccess();
    expect(b.current).toBe("closed");
    expect(b.canRequest(100)).toBe(true);
  });

  it("a failed half-open probe re-opens the breaker", () => {
    const b = new CircuitBreaker({ failureThreshold: 1, openMs: 100, halfOpenMaxProbes: 1 });
    b.onFailure(0);
    expect(b.canRequest(100)).toBe(true); // enter half-open
    b.onFailure(100); // trial fails
    expect(b.current).toBe("open");
    expect(b.canRequest(150)).toBe(false); // window restarted
  });
});

describe("consistency guard", () => {
  it("uses the median as consensus so one liar can't move the reference", () => {
    expect(
      consensusHeight([
        { endpointId: "a", height: 100 },
        { endpointId: "b", height: 101 },
        { endpointId: "c", height: 100 },
        { endpointId: "liar", height: 999999 },
      ]),
    ).toBe(100);
  });

  it("quarantines a lagging endpoint but not those within slack", () => {
    const q = quarantineOutliers(
      [
        { endpointId: "ok-1", height: 100 },
        { endpointId: "ok-2", height: 101 },
        { endpointId: "ok-3", height: 99 },
        { endpointId: "stale", height: 90 }, // > maxLagBlocks (3) behind median 100
      ],
      { maxLagBlocks: 3, maxLeadBlocks: 2 },
    );
    expect([...q]).toEqual(["stale"]);
  });

  it("quarantines a forked endpoint that is suspiciously ahead", () => {
    const q = quarantineOutliers(
      [
        { endpointId: "a", height: 100 },
        { endpointId: "b", height: 100 },
        { endpointId: "fork", height: 110 }, // > maxLeadBlocks (2) ahead
      ],
      { maxLagBlocks: 3, maxLeadBlocks: 2 },
    );
    expect([...q]).toEqual(["fork"]);
  });

  it("ignores failed probes (null) — that's the breaker's job, not consistency", () => {
    const q = quarantineOutliers([
      { endpointId: "a", height: 100 },
      { endpointId: "b", height: 100 },
      { endpointId: "down", height: null },
    ]);
    expect(q.has("down")).toBe(false);
  });
});
