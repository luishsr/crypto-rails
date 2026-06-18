import type { Money } from "@crypto-rails/events";
import type { BlockHeader, ChainAdapter, IndexedBlock, ObservedCredit } from "../core/types.js";

/**
 * Minimal Bitcoin-Core-style JSON-RPC transport. UTXO chains have no ethers/viem
 * equivalent, so we model just the calls the indexer needs. Injected so the
 * adapter is testable and so it can point at node-gateway like the EVM side.
 */
export interface JsonRpcClient {
  call<T>(method: string, params: unknown[]): Promise<T>;
}

/** Shapes of the Bitcoin Core RPC responses we consume (verbosity=2 block). */
interface RpcVout {
  value: number; // BTC as a JSON number — converted to satoshi WITHOUT float math
  n: number; // output index (vout)
  scriptPubKey: { address?: string; addresses?: string[] };
}
interface RpcTx {
  txid: string;
  vout: RpcVout[];
}
interface RpcBlock {
  hash: string;
  height: number;
  previousblockhash?: string; // absent for the genesis block only
  tx: RpcTx[];
}

/**
 * UTXO adapter (Bitcoin / Litecoin). Reorg handling is identical to EVM because
 * `previousblockhash` is the exact analogue of EVM's `parentHash`; the common
 * ancestor walk in core/reorg.ts is reused verbatim.
 */
export class UtxoAdapter implements ChainAdapter {
  readonly family = "utxo" as const;

  constructor(
    readonly chain: string,
    private readonly rpc: JsonRpcClient,
    private readonly nativeAsset: string,
    private readonly nativeScale: number, // 8 for BTC/LTC
  ) {}

  async getTipNumber(): Promise<number> {
    return this.rpc.call<number>("getblockcount", []);
  }

  async getHeaderByNumber(height: number): Promise<BlockHeader | null> {
    const tip = await this.getTipNumber();
    if (height > tip) return null;
    const hash = await this.rpc.call<string>("getblockhash", [height]);
    return this.getHeaderByHash(hash);
  }

  async getHeaderByHash(hash: string): Promise<BlockHeader> {
    // verbosity 1 = block with tx ids only; enough for header/parent links.
    const b = await this.rpc.call<RpcBlock>("getblock", [hash, 1]);
    return { number: b.height, hash: b.hash, parentHash: b.previousblockhash ?? "" };
  }

  async getBlock(height: number): Promise<IndexedBlock> {
    const hash = await this.rpc.call<string>("getblockhash", [height]);
    // verbosity 2 = fully-decoded transactions, so we get every output's value
    // and address in one call instead of N getrawtransaction round trips.
    const b = await this.rpc.call<RpcBlock>("getblock", [hash, 2]);
    const header: BlockHeader = { number: b.height, hash: b.hash, parentHash: b.previousblockhash ?? "" };
    const credits: ObservedCredit[] = [];
    const txHashes: string[] = [];

    for (const tx of b.tx) {
      txHashes.push(tx.txid);
      for (const out of tx.vout) {
        const address = out.scriptPubKey.address ?? out.scriptPubKey.addresses?.[0];
        if (address === undefined) continue; // non-standard / OP_RETURN output
        credits.push({
          txHash: tx.txid,
          position: out.n,
          kind: "vout",
          toAddress: address,
          asset: this.nativeAsset,
          amount: { asset: this.nativeAsset, units: btcToSatoshi(out.value, this.nativeScale), scale: this.nativeScale },
        });
      }
    }
    return { header, txHashes, credits };
  }
}

/**
 * Convert a BTC-denominated JSON number to integer minor units (satoshi) WITHOUT
 * floating-point multiplication. `0.1 * 1e8` is not exactly 10_000_000 in
 * float64; `toFixed(scale)` renders the shortest correctly-rounded decimal, and
 * we then strip the point to get the exact integer string. This is the UTXO
 * counterpart of "money is never a float".
 */
export function btcToSatoshi(btc: number, scale: number): string {
  const fixed = btc.toFixed(scale); // e.g. "0.10000000"
  const neg = fixed.startsWith("-");
  const [whole, frac = ""] = (neg ? fixed.slice(1) : fixed).split(".");
  const digits = `${whole}${frac.padEnd(scale, "0")}`.replace(/^0+(?=\d)/, "");
  return neg && digits !== "0" ? `-${digits}` : digits;
}
