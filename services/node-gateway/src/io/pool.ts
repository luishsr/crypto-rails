import { Endpoint } from "./endpoint.js";
import type { RpcTransport } from "./rpcClient.js";
import { rankCandidates, selectEndpoint } from "../core/selection.js";
import { hedge, type Attempt } from "../core/hedge.js";
import { isReadMethod, type EndpointConfig, type JsonRpcRequest, type JsonRpcResponse } from "../core/types.js";
import type { Logger } from "./logger.js";

export class NoHealthyEndpointError extends Error {
  constructor(chain: string) {
    super(`no healthy endpoint available for chain "${chain}"`);
    this.name = "NoHealthyEndpointError";
  }
}

export interface PoolOptions {
  readonly hedgeDelayMs: number;
  readonly maxHedges: number;
  readonly now?: () => number;
}

/**
 * The per-chain provider pool: the runtime that turns a JSON-RPC request into a
 * call against the best available upstream, applying every policy in the right
 * order — rate limit, circuit breaker, consistency quarantine, latency-aware
 * selection, and (for reads) hedging across tiers.
 *
 *   reads  → hedged across the ranked, usable endpoints (self-hosted first,
 *            managed as the spillover). Tail-latency insurance + free failover.
 *   writes → dispatched to exactly ONE endpoint (the single best). Broadcasting
 *            the same signed tx twice is wasteful and can confuse nonce tracking,
 *            so writes never hedge; they fail over only after a hard failure.
 */
export class ProviderPool {
  private readonly endpoints: Endpoint[];

  constructor(
    readonly chain: string,
    configs: readonly EndpointConfig[],
    private readonly transport: RpcTransport,
    private readonly opts: PoolOptions,
    private readonly log: Logger,
  ) {
    const start = (opts.now ?? Date.now)();
    this.endpoints = configs.map((c) => new Endpoint(c, undefined, start));
  }

  /** Exposed so the health checker can probe heads and flip quarantine flags. */
  get all(): readonly Endpoint[] {
    return this.endpoints;
  }

  async request(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    return isReadMethod(req.method) ? this.read(req) : this.write(req);
  }

  // ---- writes: single best endpoint, fail over only on hard failure ----------
  private async write(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    const now = (this.opts.now ?? Date.now)();
    const ranked = rankCandidates(this.endpoints.map((e) => e.toCandidate(now)));
    if (ranked.length === 0) throw new NoHealthyEndpointError(this.chain);

    let lastErr: unknown;
    for (const cand of ranked) {
      const ep = this.byId(cand.id);
      try {
        return await this.dispatch(ep, req, new AbortController().signal);
      } catch (err) {
        lastErr = err;
        this.log.warn("write failover", { chain: this.chain, endpoint: ep.cfg.id, err: String(err) });
      }
    }
    throw lastErr ?? new NoHealthyEndpointError(this.chain);
  }

  // ---- reads: hedge across the ranked usable endpoints -----------------------
  private async read(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    const now = (this.opts.now ?? Date.now)();
    const ranked = rankCandidates(this.endpoints.map((e) => e.toCandidate(now)));
    if (ranked.length === 0) throw new NoHealthyEndpointError(this.chain);

    const attempts: Attempt<JsonRpcResponse>[] = ranked.map(
      (cand) => (signal) => this.dispatch(this.byId(cand.id), req, signal),
    );
    return hedge(attempts, { hedgeDelayMs: this.opts.hedgeDelayMs, maxAttempts: this.opts.maxHedges });
  }

  /**
   * One call against one endpoint, with all the bookkeeping. Spends a rate
   * token, times the call, and records success/failure into the breaker + EWMAs.
   * A hedge that we abort (a loser) is NOT counted as an endpoint failure — it
   * didn't fail, we cancelled it.
   */
  private async dispatch(ep: Endpoint, req: JsonRpcRequest, signal: AbortSignal): Promise<JsonRpcResponse> {
    const now = (this.opts.now ?? Date.now)();
    if (!ep.bucket.tryRemove(now)) throw new Error(`rate limited: ${ep.cfg.id}`);

    const start = (this.opts.now ?? Date.now)();
    try {
      const res = await this.transport.call(ep.cfg.url, req, signal);
      ep.recordSuccess((this.opts.now ?? Date.now)() - start);
      return res;
    } catch (err) {
      if (signal.aborted) throw err; // cancelled hedge loser: don't penalise it
      ep.recordFailure((this.opts.now ?? Date.now)(), (this.opts.now ?? Date.now)() - start);
      throw err;
    }
  }

  private byId(id: string): Endpoint {
    const ep = this.endpoints.find((e) => e.cfg.id === id);
    if (!ep) throw new Error(`unknown endpoint ${id}`);
    return ep;
  }
}
