import type { ProviderPool } from "./pool.js";
import type { Endpoint } from "./endpoint.js";
import { quarantineOutliers, type ConsistencyConfig, type HeadReport } from "../core/consistency.js";
import type { RpcTransport } from "./rpcClient.js";
import type { JsonRpcRequest } from "../core/types.js";
import type { Logger } from "./logger.js";

/**
 * Periodic active health checks. Two jobs on each pass:
 *
 *   1. Liveness/recovery: probe every endpoint's head height directly (bypassing
 *      selection). A success on a half-open breaker closes it — this is the path
 *      back to service for a recovered provider. A failure feeds the breaker so a
 *      silently-degraded node trips even with no live traffic.
 *   2. Consistency: feed all the heads into the pure consistency guard and set
 *      each endpoint's quarantine flag, isolating any provider on a stale or
 *      forked view of the chain.
 *
 * Head height is also the signal for "block progress" — an endpoint whose height
 * stops advancing while consensus moves on is quarantined as a laggard.
 */
export class HealthChecker {
  constructor(
    private readonly pool: ProviderPool,
    private readonly transport: RpcTransport,
    /** Head-height JSON-RPC call for this chain family (e.g. eth_blockNumber). */
    private readonly headProbe: Omit<JsonRpcRequest, "id">,
    /** Parse the probe result into an integer height (hex for EVM, int for UTXO). */
    private readonly parseHeight: (result: unknown) => number,
    private readonly consistencyCfg: ConsistencyConfig,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  async runOnce(): Promise<void> {
    const reports = await Promise.all(this.pool.all.map((ep) => this.probe(ep)));
    const quarantined = quarantineOutliers(reports, this.consistencyCfg);

    for (const ep of this.pool.all) {
      const wasQuarantined = ep.quarantined;
      ep.quarantined = quarantined.has(ep.cfg.id);
      if (ep.quarantined && !wasQuarantined) {
        this.log.warn("endpoint quarantined (head inconsistent)", {
          chain: this.pool.chain,
          endpoint: ep.cfg.id,
          head: ep.lastHead,
        });
      } else if (!ep.quarantined && wasQuarantined) {
        this.log.info("endpoint re-converged", { chain: this.pool.chain, endpoint: ep.cfg.id });
      }
    }
  }

  private async probe(ep: Endpoint): Promise<HeadReport> {
    const start = this.now();
    try {
      const res = await this.transport.call(
        ep.cfg.url,
        { jsonrpc: "2.0", id: 0, method: this.headProbe.method, ...(this.headProbe.params !== undefined ? { params: this.headProbe.params } : {}) },
        AbortSignal.timeout(3_000),
      );
      if (res.error) throw new Error(res.error.message);
      const height = this.parseHeight(res.result);
      ep.recordSuccess(this.now() - start);
      ep.lastHead = height;
      return { endpointId: ep.cfg.id, height };
    } catch (err) {
      ep.recordFailure(this.now(), this.now() - start);
      this.log.warn("health probe failed", { chain: this.pool.chain, endpoint: ep.cfg.id, err: String(err) });
      return { endpointId: ep.cfg.id, height: null };
    }
  }
}
