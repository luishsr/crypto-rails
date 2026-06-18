import { ProviderTier, type EndpointConfig, type JsonRpcRequest } from "./core/types.js";

/**
 * Per-chain wiring: the ordered endpoint list and how to read this chain's head
 * height for the health/consistency checks. In production these URLs come from
 * config/secrets (managed-provider keys are secrets); the defaults below show
 * the intended shape — self-hosted first (tier 0), managed providers as the
 * fallback tier (tier 1).
 */
export interface ChainSetup {
  readonly chain: string;
  readonly endpoints: EndpointConfig[];
  /** The head-height probe for this family. */
  readonly headProbe: Omit<JsonRpcRequest, "id">;
  /** Decode the probe result to an integer height. */
  readonly parseHeight: (result: unknown) => number;
}

const evmHead = {
  headProbe: { jsonrpc: "2.0", method: "eth_blockNumber" } as Omit<JsonRpcRequest, "id">,
  // EVM returns a 0x-prefixed hex quantity.
  parseHeight: (r: unknown): number => Number(BigInt(String(r))),
};

const utxoHead = {
  headProbe: { jsonrpc: "2.0", method: "getblockcount" } as Omit<JsonRpcRequest, "id">,
  parseHeight: (r: unknown): number => Number(r),
};

function env(key: string, fallback: string): string {
  return process.env[key] ?? fallback;
}

/**
 * Self-hosted nodes get a generous token bucket (it's our own capacity); managed
 * providers get a conservative one matched to the contracted plan so we never
 * blow their rate cap and earn a 429 storm.
 */
export function defaultSetups(): ChainSetup[] {
  return [
    {
      chain: "ethereum",
      ...evmHead,
      endpoints: [
        { id: "eth-self-1", chain: "ethereum", tier: ProviderTier.SelfHosted, url: env("ETH_SELF_1", "http://geth-1:8545"), rateCapacity: 500, rateRefillPerSec: 500 },
        { id: "eth-self-2", chain: "ethereum", tier: ProviderTier.SelfHosted, url: env("ETH_SELF_2", "http://geth-2:8545"), rateCapacity: 500, rateRefillPerSec: 500 },
        { id: "eth-alchemy", chain: "ethereum", tier: ProviderTier.Managed, url: env("ETH_ALCHEMY", "https://eth-mainnet.g.alchemy.com/v2/KEY"), rateCapacity: 50, rateRefillPerSec: 25 },
        { id: "eth-infura", chain: "ethereum", tier: ProviderTier.Managed, url: env("ETH_INFURA", "https://mainnet.infura.io/v3/KEY"), rateCapacity: 50, rateRefillPerSec: 25 },
      ],
    },
    {
      chain: "bitcoin",
      ...utxoHead,
      endpoints: [
        { id: "btc-self-1", chain: "bitcoin", tier: ProviderTier.SelfHosted, url: env("BTC_SELF_1", "http://bitcoind-1:8332"), rateCapacity: 100, rateRefillPerSec: 100 },
        { id: "btc-quicknode", chain: "bitcoin", tier: ProviderTier.Managed, url: env("BTC_QUICKNODE", "https://example.quiknode.pro/KEY"), rateCapacity: 25, rateRefillPerSec: 15 },
      ],
    },
  ];
}
