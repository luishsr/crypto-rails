import {
  createPublicClient, createWalletClient, http, defineChain, parseEther, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { config } from "./config";

const anvil = defineChain({
  id: config.chainId,
  name: "anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [config.anvilRpc] } },
});

export const publicClient = createPublicClient({ chain: anvil, transport: http(config.anvilRpc) });

const faucet = createWalletClient({
  account: privateKeyToAccount(config.faucetKey as Hex),
  chain: anvil,
  transport: http(config.anvilRpc),
});

export async function blockNumber(): Promise<number> {
  return Number(await publicClient.getBlockNumber());
}

/** Simulate an inbound on-chain deposit: send ETH from the faucet to `address`. */
export async function sendDeposit(address: string, amountEth: string): Promise<string> {
  return faucet.sendTransaction({ to: address as Hex, value: parseEther(amountEth) });
}

export async function ethBalance(address: string): Promise<bigint> {
  return publicClient.getBalance({ address: address as Hex });
}
