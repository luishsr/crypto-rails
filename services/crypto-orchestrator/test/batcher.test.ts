import { describe, it, expect } from "vitest";
import { TransactionBatcher, type Scheduler } from "../src/core/batcher.js";

/** A manual scheduler: capture the timer callback and fire it on demand. */
function manualScheduler(): { scheduler: Scheduler; fire: () => void; armed: () => boolean } {
  let cb: (() => void) | null = null;
  return {
    scheduler: {
      schedule(fn) {
        cb = fn;
        return () => {
          cb = null;
        };
      },
    },
    fire: () => {
      const f = cb;
      cb = null;
      f?.();
    },
    armed: () => cb !== null,
  };
}

const opts = { maxBatchSize: 3, maxWaitMs: 50, maxInFlightBatches: 1, maxQueueDepth: 100 };

describe("TransactionBatcher — size trigger", () => {
  it("flushes immediately when the batch is full, routing each result back", async () => {
    const seen: number[][] = [];
    const flush = async (items: number[]): Promise<string[]> => {
      seen.push(items);
      return items.map((n) => `tx-${n}`);
    };
    const m = manualScheduler();
    const b = new TransactionBatcher(flush, opts, m.scheduler);

    const results = await Promise.all([b.submit(1), b.submit(2), b.submit(3)]);
    expect(seen).toEqual([[1, 2, 3]]); // one batch of exactly maxBatchSize
    expect(results).toEqual(["tx-1", "tx-2", "tx-3"]); // results routed per item
  });
});

describe("TransactionBatcher — time trigger", () => {
  it("flushes a partial batch when the window elapses", async () => {
    const seen: number[][] = [];
    const flush = async (items: number[]): Promise<string[]> => {
      seen.push(items);
      return items.map((n) => `tx-${n}`);
    };
    const m = manualScheduler();
    const b = new TransactionBatcher(flush, opts, m.scheduler);

    const p1 = b.submit(1);
    const p2 = b.submit(2); // only 2 < maxBatchSize, so nothing flushes yet
    expect(seen).toEqual([]);
    expect(m.armed()).toBe(true); // partial-flush timer is armed

    m.fire(); // window elapses
    expect(await Promise.all([p1, p2])).toEqual(["tx-1", "tx-2"]);
    expect(seen).toEqual([[1, 2]]);
  });
});

describe("TransactionBatcher — backpressure (maxInFlightBatches)", () => {
  it("does not start a second batch while one is in flight, then drains it", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let call = 0;

    const flush = async (items: number[]): Promise<string[]> => {
      call += 1;
      if (call === 1) {
        order.push("batch1-start");
        await gate; // hold the first batch open
        order.push("batch1-done");
      } else {
        order.push("batch2");
      }
      return items.map((n) => `tx-${n}`);
    };
    const m = manualScheduler();
    const b = new TransactionBatcher(flush, opts, m.scheduler);

    const first = [b.submit(1), b.submit(2), b.submit(3)]; // fills batch 1, starts flushing
    const second = [b.submit(4), b.submit(5), b.submit(6)]; // queued behind the in-flight cap

    await Promise.resolve();
    expect(b.inFlightBatches).toBe(1); // only one batch running
    expect(order).toEqual(["batch1-start"]);

    release(); // let batch 1 finish; batch 2 should then start
    await Promise.all([...first, ...second]);
    expect(order).toEqual(["batch1-start", "batch1-done", "batch2"]);
  });
});

describe("TransactionBatcher — failure isolation", () => {
  it("rejects every caller in a batch that fails to flush", async () => {
    const flush = async (): Promise<string[]> => {
      throw new Error("gateway 503");
    };
    const b = new TransactionBatcher(flush, opts, manualScheduler().scheduler);
    const results = await Promise.allSettled([b.submit(1), b.submit(2), b.submit(3)]);
    expect(results.every((r) => r.status === "rejected")).toBe(true);
  });
});
