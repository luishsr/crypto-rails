import { parseAbiItem, type PublicClient, type Address, type Hash } from "viem";
import type { Money } from "@crypto-rails/events";
import type { BlockHeader, ChainAdapter, IndexedBlock, ObservedCredit } from "../core/types.js";

/** A token we watch on this chain. Custodians whitelist tokens, so we only need
 *  decimals/symbol for a known set rather than resolving them on the fly. */
export interface TokenSpec {
  readonly address: Address;
  readonly asset: string;
  readonly scale: number; // ERC-20 decimals
}

const TRANSFER_EVENT = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)",
);

/**
 * EVM adapter (Ethereum / BSC / Polygon). Wraps a viem PublicClient — injected,
 * so the indexer never constructs a transport and the adapter can be exercised
 * against a mock client. In production that client points at node-gateway
 * (:8081), which is what gives us the self-hosted-then-managed failover for free.
 */
export class EvmAdapter implements ChainAdapter {
  readonly family = "evm" as const;

  constructor(
    readonly chain: string,
    private readonly client: PublicClient,
    private readonly nativeAsset: string,
    private readonly nativeScale: number,
    /** Whitelisted ERC-20s to scan for, keyed by lowercased contract address. */
    private readonly tokens: ReadonlyMap<string, TokenSpec>,
  ) {}

  async getTipNumber(): Promise<number> {
    return Number(await this.client.getBlockNumber());
  }

  async getHeaderByNumber(height: number): Promise<BlockHeader | null> {
    try {
      const b = await this.client.getBlock({ blockNumber: BigInt(height), includeTransactions: false });
      return { number: Number(b.number), hash: b.hash, parentHash: b.parentHash };
    } catch {
      // viem throws if the block does not exist yet (height beyond tip).
      return null;
    }
  }

  async getHeaderByHash(hash: string): Promise<BlockHeader> {
    const b = await this.client.getBlock({ blockHash: hash as Hash, includeTransactions: false });
    return { number: Number(b.number), hash: b.hash, parentHash: b.parentHash };
  }

  async getBlock(height: number): Promise<IndexedBlock> {
    // One round trip for the block (with full txs for native transfers) and one
    // for the ERC-20 Transfer logs of our whitelisted tokens in this block.
    const block = await this.client.getBlock({ blockNumber: BigInt(height), includeTransactions: true });
    const header: BlockHeader = { number: Number(block.number), hash: block.hash, parentHash: block.parentHash };
    const credits: ObservedCredit[] = [];
    const txHashes: string[] = [];

    for (const tx of block.transactions) {
      txHashes.push(tx.hash);
      // Native value transfer. Internal transfers (contract calls) are NOT
      // covered here — those need trace_block; out of scope for top-level
      // deposit attribution, which is what custodial deposit addresses receive.
      if (tx.to !== null && tx.value > 0n) {
        credits.push({
          txHash: tx.hash,
          position: 0,
          kind: "native",
          toAddress: tx.to,
          asset: this.nativeAsset,
          amount: this.money(tx.value, this.nativeAsset, this.nativeScale),
        });
      }
    }

    if (this.tokens.size > 0) {
      const logs = await this.client.getLogs({
        address: [...this.tokens.values()].map((t) => t.address),
        event: TRANSFER_EVENT,
        fromBlock: BigInt(height),
        toBlock: BigInt(height),
        strict: true, // only return logs whose args fully decode against the ABI
      });
      for (const log of logs) {
        const token = this.tokens.get(log.address.toLowerCase());
        // logIndex/transactionHash are null only for pending logs; mined logs have both.
        if (!token || log.logIndex === null || log.transactionHash === null) continue;
        credits.push({
          txHash: log.transactionHash,
          position: log.logIndex,
          kind: "logIndex",
          toAddress: log.args.to,
          asset: token.asset,
          amount: this.money(log.args.value, token.asset, token.scale),
        });
      }
    }

    return { header, txHashes, credits };
  }

  private money(units: bigint, asset: string, scale: number): Money {
    // Minor units as a decimal string — wei overflows float64, so it is NEVER a
    // number on the wire (overview.md convention #1).
    return { asset, units: units.toString(), scale };
  }
}
