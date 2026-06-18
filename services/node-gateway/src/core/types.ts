/**
 * Provider tiers, lowest number = highest preference. The whole failover policy
 * is "prefer the lowest tier that still has a healthy endpoint":
 *
 *   tier 0  SELF_HOSTED  — our own nodes: no per-request cost, no third-party
 *                          trust, lowest latency. Default for everything.
 *   tier 1  MANAGED      — Infura/Alchemy/QuickNode: pay-per-call, but huge
 *                          capacity and independent failure domains. The safety
 *                          net that buys the last "nines" of uptime.
 *
 * The self-hosted-vs-managed tradeoff is written up in docs/adr/0004.
 */
export enum ProviderTier {
  SelfHosted = 0,
  Managed = 1,
}

export interface EndpointConfig {
  readonly id: string;
  readonly chain: string;
  readonly tier: ProviderTier;
  readonly url: string;
  /** Sustained request budget (token-bucket capacity / refill per second). */
  readonly rateCapacity: number;
  readonly rateRefillPerSec: number;
}

/** JSON-RPC 2.0 request/response shapes — the wire format we proxy. */
export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: number | string | null;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: number | string | null;
  readonly result?: unknown;
  readonly error?: { code: number; message: string };
}

/** Methods that are read-only and therefore safe to hedge / retry / fan out. */
export const READ_METHODS: ReadonlySet<string> = new Set([
  "eth_blockNumber",
  "eth_getBlockByNumber",
  "eth_getBlockByHash",
  "eth_getLogs",
  "eth_call",
  "eth_getBalance",
  "eth_getTransactionReceipt",
  "eth_getTransactionByHash",
  "eth_chainId",
  "eth_gasPrice",
  "eth_feeHistory",
  // UTXO read methods (Bitcoin Core)
  "getblockcount",
  "getblockhash",
  "getblock",
  "getrawtransaction",
]);

export function isReadMethod(method: string): boolean {
  return READ_METHODS.has(method);
}
