import {
  estimateEip1559,
  DEFAULT_EIP1559_OPTIONS,
  type Eip1559Estimate,
  type Eip1559Options,
  type FeeSampleWindow,
} from "../core/eip1559.js";
import type { GatewayClient } from "./gateway.js";
import type { Cache } from "./cache.js";

export interface FeeOracleOptions {
  /** feeHistory look-back in blocks. */
  blockCount: number;
  /** Cache TTL — a few seconds, less than a block, so estimates stay fresh. */
  ttlSeconds: number;
  eip1559: Eip1559Options;
}

export const DEFAULT_FEE_ORACLE_OPTIONS: FeeOracleOptions = {
  blockCount: 20,
  ttlSeconds: 5,
  eip1559: DEFAULT_EIP1559_OPTIONS,
};

interface SerialisedWindow {
  baseFees: string[];
  tips: { slow: string[]; normal: string[]; fast: string[] };
}

/**
 * Ties the live upstream (node-gateway) and the Redis cache to the pure EIP-1559
 * estimator. The cache collapses a burst of estimate requests into ONE upstream
 * `eth_feeHistory` per chain per TTL window — the throughput point of an oracle.
 */
export class FeeOracle {
  constructor(
    private readonly gateway: GatewayClient,
    private readonly cache: Cache,
    private readonly opts: FeeOracleOptions = DEFAULT_FEE_ORACLE_OPTIONS,
  ) {}

  async estimateEvm(chain: string): Promise<Eip1559Estimate> {
    const window = await this.feeWindow(chain);
    return estimateEip1559(window, this.opts.eip1559);
  }

  async utxoFeeRate(chain: string): Promise<bigint> {
    const key = `gasoracle:feerate:${chain}`;
    const cached = await this.cache.get(key);
    if (cached !== null) return BigInt(cached);
    const rate = await this.gateway.feeRate(chain);
    await this.cache.set(key, rate.toString(), this.opts.ttlSeconds);
    return rate;
  }

  private async feeWindow(chain: string): Promise<FeeSampleWindow> {
    const key = `gasoracle:feehistory:${chain}`;
    const cached = await this.cache.get(key);
    if (cached !== null) return deserialise(JSON.parse(cached) as SerialisedWindow);

    const window = await this.gateway.feeHistory(chain, this.opts.blockCount);
    await this.cache.set(key, JSON.stringify(serialise(window)), this.opts.ttlSeconds);
    return window;
  }
}

function serialise(w: FeeSampleWindow): SerialisedWindow {
  const s = (xs: bigint[]): string[] => xs.map((x) => x.toString());
  return { baseFees: s(w.baseFees), tips: { slow: s(w.tips.slow), normal: s(w.tips.normal), fast: s(w.tips.fast) } };
}

function deserialise(w: SerialisedWindow): FeeSampleWindow {
  const b = (xs: string[]): bigint[] => xs.map((x) => BigInt(x));
  return { baseFees: b(w.baseFees), tips: { slow: b(w.tips.slow), normal: b(w.tips.normal), fast: b(w.tips.fast) } };
}
