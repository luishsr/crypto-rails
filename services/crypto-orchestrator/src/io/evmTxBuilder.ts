import {
  createPublicClient,
  http,
  serializeTransaction,
  parseTransaction,
  keccak256,
  hexToBytes,
  bytesToHex,
  type PublicClient,
  type Hex,
  type TransactionSerializableEIP1559,
} from "viem";
import type { TxBuilder, BuiltTx, BuildInput } from "../core/txBuilder.js";
import type { Signature } from "../grpc/signing.js";

/**
 * The REAL EVM transaction builder (the one the JD's withdrawal path needs).
 *
 * `build` assembles an EIP-1559 typed transaction, pulls the live nonce and base
 * fee from the chain (via node-gateway), and derives the single keccak256 sighash
 * the signer must sign — `sighash = keccak256(0x02 ‖ rlp(unsigned fields))`.
 * `assemble` takes the signer's (r, s, yParity) back and produces the broadcast-
 * able `0x02…` raw transaction. Nothing here ever touches a private key: the
 * bytes-to-sign go to signing-service, the signature comes back, we just frame it.
 *
 * Determinism caveat: unlike the offline stub, `build` reads live chain state
 * (nonce, base fee), so it is NOT a pure function. The saga persists the BuiltTx
 * (fromAddress + unsignedTx) after building, so a crash-restart re-broadcasts the
 * SAME signed tx rather than rebuilding at a new nonce — preserving the
 * "(from, nonce) is the idempotency key on-chain" guarantee.
 */
export interface EvmChainConfig {
  chainId: number;
  /** node-gateway per-chain RPC route, e.g. http://node-gateway:8081/rpc/ethereum */
  rpcUrl: string;
  /** Omnibus hot-custody address funding withdrawals on this chain. */
  hotAddress: string;
}

const ONE_GWEI = 1_000_000_000n;
const NATIVE_TRANSFER_GAS = 21_000n;

export class EvmTxBuilder implements TxBuilder {
  private readonly clients = new Map<string, PublicClient>();

  constructor(
    private readonly chains: Record<string, EvmChainConfig>,
    /** Builder for non-EVM chains (UTXO); demo wires the deterministic stub. */
    private readonly fallback?: TxBuilder,
  ) {}

  private client(chain: string, rpcUrl: string): PublicClient {
    let c = this.clients.get(chain);
    if (!c) {
      c = createPublicClient({ transport: http(rpcUrl) });
      this.clients.set(chain, c);
    }
    return c;
  }

  async build(input: BuildInput): Promise<BuiltTx> {
    const cfg = this.chains[input.chain];
    if (input.family !== "evm" || !cfg) {
      if (this.fallback) return this.fallback.build(input);
      throw new Error(`EvmTxBuilder: no EVM config for chain '${input.chain}'`);
    }

    const client = this.client(input.chain, cfg.rpcUrl);
    const from = cfg.hotAddress as Hex;

    // Live nonce (pending, so back-to-back withdrawals from the omnibus don't
    // collide) and base fee for an EIP-1559 fee market.
    const [nonce, block] = await Promise.all([
      client.getTransactionCount({ address: from, blockTag: "pending" }),
      client.getBlock({ blockTag: "latest" }),
    ]);
    const baseFee = block.baseFeePerGas ?? ONE_GWEI;
    const maxPriorityFeePerGas = ONE_GWEI;
    // 2× base fee headroom absorbs a few blocks of base-fee growth before the tx
    // would be priced out — the same "surge headroom" the gas-oracle reasons about.
    const maxFeePerGas = baseFee * 2n + maxPriorityFeePerGas;

    const tx: TransactionSerializableEIP1559 = {
      type: "eip1559",
      chainId: cfg.chainId,
      nonce,
      to: input.toAddress as Hex,
      value: BigInt(input.amount.units),
      gas: NATIVE_TRANSFER_GAS,
      maxFeePerGas,
      maxPriorityFeePerGas,
    };

    const serialized = serializeTransaction(tx);
    const sighash = keccak256(serialized); // the 32 bytes the signer signs directly
    return {
      fromAddress: cfg.hotAddress,
      sighashes: [hexToBytes(sighash)],
      unsignedTx: hexToBytes(serialized),
    };
  }

  assemble(built: BuiltTx, signatures: Signature[]): string {
    // Recover the structured tx fields from the serialized unsigned bytes, then
    // re-serialize WITH the signature. No state threads between build and assemble.
    const unsignedHex = bytesToHex(built.unsignedTx);
    const tx = parseTransaction(unsignedHex) as TransactionSerializableEIP1559;
    const sig = signatures[0];
    if (!sig) throw new Error("EvmTxBuilder.assemble: missing signature");

    // The signer returns v as the EVM recovery id (yParity 0/1); tolerate a
    // legacy 27/28 encoding defensively.
    const yParity = sig.v <= 1 ? sig.v : sig.v - 27;
    return serializeTransaction(tx, {
      r: bytesToHex(sig.r),
      s: bytesToHex(sig.s),
      yParity,
    });
  }
}
