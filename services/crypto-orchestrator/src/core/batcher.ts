/**
 * Outbound transaction batcher for high RPS.
 *
 * WHY BATCH — the throughput reasoning:
 *  - EVM: every transaction pays a fixed 21,000-gas base cost, consumes one nonce
 *    from the hot signer, and costs one broadcast round-trip. Funnelling N payouts
 *    through a single `multicall`/batch contract pays the base cost ONCE and turns
 *    N nonce allocations into one, which is what lets a single hot key sustain a
 *    high payout rate instead of serialising on nonce contention.
 *  - UTXO: many recipients can share one transaction's inputs and overhead, so a
 *    batched payout spends far fewer vBytes per recipient and grows the UTXO set
 *    far less than N separate transactions would.
 *
 * WHY BACKPRESSURE — batching trades latency for throughput, so a slow chain must
 * never let the buffer grow without bound. Two valves bound memory and protect the
 * downstream signer/gateway:
 *   - `maxInFlightBatches`: cap concurrent flushes (don't stampede the signer);
 *   - `maxQueueDepth`: cap buffered items — `submit()` *awaits* when the buffer is
 *     full, propagating backpressure to the producer instead of dropping work.
 *
 * The batcher is generic and pure over an injected flush function and scheduler,
 * so it is unit-tested deterministically with a manual clock — no real waiting.
 */

export interface BatcherOptions {
  /** Flush as soon as this many items are buffered (size trigger). */
  maxBatchSize: number;
  /** Flush a partial batch after this long, so latency stays bounded (time trigger). */
  maxWaitMs: number;
  /** Maximum concurrent in-flight flushes (signer/gateway protection). */
  maxInFlightBatches: number;
  /** Hard cap on buffered items; submit() blocks above this (backpressure). */
  maxQueueDepth: number;
}

/** Flushes a batch and returns exactly one result per input item, in order. */
export type FlushFn<I, R> = (items: I[]) => Promise<R[]>;

/** A timer seam so the time-trigger is testable with a fake clock. */
export interface Scheduler {
  schedule(fn: () => void, ms: number): () => void; // returns a cancel handle
}

export const realScheduler: Scheduler = {
  schedule(fn, ms) {
    const t = setTimeout(fn, ms);
    // Don't let a pending flush timer keep the process alive on shutdown.
    (t as { unref?: () => void }).unref?.();
    return () => clearTimeout(t);
  },
};

interface Pending<I, R> {
  item: I;
  resolve: (r: R) => void;
  reject: (e: unknown) => void;
}

export class TransactionBatcher<I, R> {
  private readonly queue: Pending<I, R>[] = [];
  private readonly running = new Set<Promise<void>>();
  private readonly slotWaiters: (() => void)[] = [];
  private inFlight = 0;
  private cancelTimer: (() => void) | null = null;
  private closed = false;

  constructor(
    private readonly flush: FlushFn<I, R>,
    private readonly opts: BatcherOptions,
    private readonly scheduler: Scheduler = realScheduler,
  ) {}

  get queueDepth(): number {
    return this.queue.length;
  }
  get inFlightBatches(): number {
    return this.inFlight;
  }

  /**
   * Enqueue one item; the returned promise resolves with that item's flush result.
   * If the buffer is full it AWAITS a free slot (backpressure) before enqueuing.
   */
  async submit(item: I): Promise<R> {
    if (this.closed) throw new Error("batcher is draining/closed");
    while (this.queue.length >= this.opts.maxQueueDepth) {
      await new Promise<void>((res) => this.slotWaiters.push(res));
      if (this.closed) throw new Error("batcher is draining/closed");
    }
    return new Promise<R>((resolve, reject) => {
      this.queue.push({ item, resolve, reject });
      this.onEnqueue();
    });
  }

  private onEnqueue(): void {
    if (this.queue.length >= this.opts.maxBatchSize) {
      this.pump();
    } else if (!this.cancelTimer) {
      // Arm the partial-flush timer so a trickle of items still leaves on time.
      this.cancelTimer = this.scheduler.schedule(() => {
        this.cancelTimer = null;
        this.pump();
      }, this.opts.maxWaitMs);
    }
  }

  /** Start as many batches as the in-flight budget allows. */
  private pump(): void {
    while (this.queue.length > 0 && this.inFlight < this.opts.maxInFlightBatches) {
      const batch = this.queue.splice(0, this.opts.maxBatchSize);
      this.wakeWaiters();
      this.inFlight += 1;
      const pr = this.runBatch(batch);
      this.running.add(pr);
      void pr.finally(() => this.running.delete(pr));
    }
    if (this.queue.length === 0 && this.cancelTimer) {
      this.cancelTimer();
      this.cancelTimer = null;
    }
  }

  private async runBatch(batch: Pending<I, R>[]): Promise<void> {
    try {
      const results = await this.flush(batch.map((b) => b.item));
      if (results.length !== batch.length) {
        const err = new Error(`flush returned ${results.length} results for ${batch.length} items`);
        for (const b of batch) b.reject(err);
      } else {
        batch.forEach((b, i) => b.resolve(results[i] as R));
      }
    } catch (err) {
      // A whole-batch failure rejects each caller; the saga's own compensation
      // (Release) handles the per-withdrawal unwind upstream.
      for (const b of batch) b.reject(err);
    } finally {
      this.inFlight -= 1;
      this.wakeWaiters();
      if (this.queue.length > 0) this.pump(); // a slot freed: drain more
    }
  }

  private wakeWaiters(): void {
    while (this.slotWaiters.length > 0 && this.queue.length < this.opts.maxQueueDepth) {
      this.slotWaiters.shift()?.();
    }
  }

  /** Flush everything and wait for all in-flight batches (graceful shutdown). */
  async drain(): Promise<void> {
    this.closed = true;
    if (this.cancelTimer) {
      this.cancelTimer();
      this.cancelTimer = null;
    }
    this.wakeWaiters(); // release any blocked submitters so they observe `closed`
    while (this.queue.length > 0 || this.running.size > 0) {
      this.pump();
      if (this.running.size > 0) await Promise.race([...this.running]);
    }
  }
}
