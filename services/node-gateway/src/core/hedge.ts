/**
 * Request hedging for idempotent reads. Tail latency on any single provider is
 * heavy-tailed: most calls are fast, a few stall for seconds. Rather than wait
 * out a straggler, we start a *second* attempt against the next-best endpoint
 * after a short delay and take whichever returns first. This trades a little
 * extra load for a dramatically tighter p99 — the classic "hedged requests"
 * technique. Only ever used for reads (writes must hit exactly one node).
 *
 * An `attempt` is a thunk that performs one call against one already-chosen
 * endpoint. The delay scheduler is injected so the policy is testable without
 * real timers.
 */
export type Attempt<T> = (signal: AbortSignal) => Promise<T>;

export interface HedgeOptions {
  /** Wait this long for attempt N before also starting attempt N+1. */
  readonly hedgeDelayMs: number;
  /** Max simultaneous attempts (= max endpoints we are willing to spend on). */
  readonly maxAttempts: number;
  /** Injected timer; defaults to setTimeout. */
  readonly delay?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function defaultDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

/**
 * Run `attempts` with hedging. Resolves with the first successful result and
 * aborts the losers (so their sockets are freed). Rejects only if EVERY started
 * attempt fails. `attempts` must already be ordered best-first (see
 * selection.rankCandidates).
 */
export async function hedge<T>(attempts: readonly Attempt<T>[], opts: HedgeOptions): Promise<T> {
  if (attempts.length === 0) throw new Error("hedge: no attempts provided");
  const delay = opts.delay ?? defaultDelay;
  const pool = attempts.slice(0, Math.max(1, opts.maxAttempts));

  const controller = new AbortController();
  let started = 0;
  let failures = 0;
  const errors: unknown[] = [];

  return new Promise<T>((resolve, reject) => {
    const settleWin = (value: T): void => {
      controller.abort(); // cancel all other in-flight hedges
      resolve(value);
    };
    const settleLoss = (err: unknown): void => {
      failures += 1;
      errors.push(err);
      if (failures >= pool.length) {
        reject(new AggregateError(errors, "hedge: all attempts failed"));
      }
    };

    const startNext = (): void => {
      if (started >= pool.length || controller.signal.aborted) return;
      const attempt = pool[started]!;
      started += 1;
      attempt(controller.signal).then(settleWin, settleLoss);

      // Schedule the next hedge unless this was the last one.
      if (started < pool.length) {
        void delay(opts.hedgeDelayMs, controller.signal).then(() => {
          if (!controller.signal.aborted) startNext();
        });
      }
    };

    startNext();
  });
}
