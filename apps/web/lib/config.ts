// Server-only configuration: where the backend services live. Defaults target
// the docker-compose service names (the `web` container runs on the same
// network); override with env for host-based `next dev`.
export const config = {
  ledgerUrl: process.env.LEDGER_URL ?? "http://ledger-core:50051",
  walletUrl: process.env.WALLET_URL ?? "http://wallet:50054",
  signingUrl: process.env.SIGNING_URL ?? "http://signing-service:50052",
  gasOracleUrl: process.env.GAS_ORACLE_URL ?? "http://gas-oracle:8082",
  nodeGatewayUrl: process.env.NODE_GATEWAY_URL ?? "http://node-gateway:8081",
  anvilRpc: process.env.ANVIL_RPC ?? "http://anvil:8545",
  kafkaBrokers: (process.env.KAFKA_BROKERS ?? "redpanda:9092").split(","),
  chainId: Number(process.env.EVM_CHAIN_ID_ETHEREUM ?? 31337),
  // anvil account #0 — prefunded; also the omnibus hot key the signer is seeded
  // with. The console uses it to simulate inbound deposits to a user's address.
  faucetKey: process.env.FAUCET_KEY ?? "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  hotAddress: process.env.HOT_ADDRESS_ETHEREUM ?? "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
} as const;

export const ASSET = "ETH";
export const SCALE = 18;
