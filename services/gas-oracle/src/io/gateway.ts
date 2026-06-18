import type { FeeSampleWindow } from "../core/eip1559.js";

/**
 * The gas-oracle's only upstream is node-gateway (overview.md: node-gateway owns
 * provider failover on :8081). We never speak to a chain directly. For EVM we pull
 * `eth_feeHistory`; for UTXO we pull a sat/vByte estimate (`estimatesmartfee`).
 *
 * Injected as an interface so HTTP handlers are testable with a fake upstream.
 */
export interface GatewayClient {
  /** Recent base fees + per-tier tip samples for an EVM chain. */
  feeHistory(chain: string, blockCount: number): Promise<FeeSampleWindow>;
  /** Conservative sat/vByte fee rate for a UTXO chain. */
  feeRate(chain: string): Promise<bigint>;
}

/** The reward percentiles we ask the node for → slow / normal / fast tip tiers. */
const REWARD_PERCENTILES = [10, 50, 90] as const;

const hexToBigInt = (hex: string): bigint => BigInt(hex);

export class HttpGatewayClient implements GatewayClient {
  constructor(private readonly gatewayUrl: string) {}

  private async rpc<T>(chain: string, method: string, params: unknown[]): Promise<T> {
    const res = await fetch(`${this.gatewayUrl}/rpc/${chain}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!res.ok) throw new Error(`${method} on ${chain} -> HTTP ${res.status}`);
    const body = (await res.json()) as { result?: T; error?: { message: string } };
    if (body.error) throw new Error(`${method} on ${chain} -> ${body.error.message}`);
    if (body.result === undefined) throw new Error(`${method} on ${chain} -> empty result`);
    return body.result;
  }

  async feeHistory(chain: string, blockCount: number): Promise<FeeSampleWindow> {
    const raw = await this.rpc<{
      baseFeePerGas: string[];
      reward: string[][];
    }>(chain, "eth_feeHistory", [`0x${blockCount.toString(16)}`, "pending", [...REWARD_PERCENTILES]]);

    const baseFees = raw.baseFeePerGas.map(hexToBigInt);
    // reward[i] = [tip@10pct, tip@50pct, tip@90pct] for block i.
    const tipAt = (col: number): bigint[] => raw.reward.map((r) => hexToBigInt(r[col] ?? "0x0"));
    return {
      baseFees,
      tips: { slow: tipAt(0), normal: tipAt(1), fast: tipAt(2) },
    };
  }

  async feeRate(chain: string): Promise<bigint> {
    // Bitcoin Core returns BTC/kB; convert to sat/vByte: BTC/kB × 1e8 sat/BTC ÷ 1000.
    const res = await this.rpc<{ feerate?: number }>(chain, "estimatesmartfee", [2]);
    const btcPerKb = res.feerate ?? 0.0001; // sane floor if the node can't estimate
    const satPerVbyte = Math.ceil((btcPerKb * 1e8) / 1000);
    return BigInt(Math.max(1, satPerVbyte));
  }
}
