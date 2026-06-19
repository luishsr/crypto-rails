// Backend service locations. Defaults target docker-compose service names; the
// portal runs on the same network as the rest of the platform.
export const config = {
  ledgerUrl: process.env.LEDGER_URL ?? "http://ledger-core:50051",
  walletUrl: process.env.WALLET_URL ?? "http://wallet:50054",
  anvilRpc: process.env.ANVIL_RPC ?? "http://anvil:8545",
  redisUrl: process.env.REDIS_URL ?? "redis://redis:6379",
  kafkaBrokers: (process.env.KAFKA_BROKERS ?? "redpanda:9092").split(","),
  chainId: Number(process.env.EVM_CHAIN_ID_ETHEREUM ?? 31337),
  // anvil account #0 — prefunded; used to simulate inbound deposits to a customer.
  faucetKey: process.env.FAUCET_KEY ?? "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
} as const;

export const ASSET = "ETH";
export const SCALE = 18;

// Treasury / product accounting (existing ledger system-account types).
export const POOL = `sys:SUSPENSE:${ASSET}`; // lending + savings principal pool
export const INTEREST = `sys:FEEINC:${ASSET}`; // bank interest income / expense

export function userAccount(userId: string): string {
  return `acct:${userId}:${ASSET}`;
}

// DEMO TIME ACCELERATION: how many real seconds represent one year of accrual, so
// interest/yield is visibly tangible during a demo. Production accrues in real time.
export const SECONDS_PER_YEAR_DEMO = Number(process.env.YIELD_SECONDS_PER_YEAR ?? 600);
