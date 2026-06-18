import type { Money } from "./money.js";
import type { ChainFamily, Signature } from "../grpc/signing.js";

/**
 * Constructs the exact bytes to be signed and, given signatures back, assembles
 * the broadcastable transaction. This is the one genuinely chain-specific piece
 * of the withdrawal path: EVM builds an EIP-1559 typed envelope and one sighash;
 * UTXO builds one sighash per input. We model it as an injected PORT so the saga
 * stays chain-agnostic and unit-testable, and so the real construction (viem for
 * EVM, a PSBT builder for UTXO) can evolve behind a stable contract.
 *
 * Determinism matters: `build` is a pure function of its inputs, so after a crash
 * the saga can rebuild the identical unsigned tx and re-issue the (idempotent)
 * sign request — no unsigned-tx state needs to be persisted between steps.
 */
export interface BuiltTx {
  /** The omnibus hot-custody address funding this withdrawal (wallet-owned). */
  fromAddress: string;
  /** One sighash per input; EVM has exactly one. */
  sighashes: Uint8Array[];
  /** Full serialised unsigned txn (also handed to the signer for its audit log). */
  unsignedTx: Uint8Array;
}

export interface BuildInput {
  chain: string;
  family: ChainFamily;
  toAddress: string;
  amount: Money;
  fee: Money;
  /**
   * The builder resolves the funding (omnibus hot) `fromAddress`, the EVM nonce,
   * and any UTXO inputs from wallet + node-gateway state, and returns them on the
   * BuiltTx — the saga never needs to know chain plumbing.
   */
}

export interface TxBuilder {
  build(input: BuildInput): Promise<BuiltTx>;
  /** Combine the unsigned tx with the signer's signatures into a `0x…` hex blob. */
  assemble(built: BuiltTx, signatures: Signature[]): string;
}
