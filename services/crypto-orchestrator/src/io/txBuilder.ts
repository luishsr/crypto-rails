import { createHash } from "node:crypto";
import type { TxBuilder, BuiltTx, BuildInput } from "../core/txBuilder.js";
import type { Signature } from "../grpc/signing.js";

/**
 * Reference TxBuilder.
 *
 * The REAL construction is chain-specific and lives behind this port: EVM builds
 * an EIP-1559 typed envelope with viem (`serializeTransaction`) and derives the
 * single keccak256 sighash; UTXO assembles a PSBT, selecting inputs via gas-oracle
 * and producing one sighash per input. That logic is wired in CI alongside the
 * generated chain clients. This offline reference produces *deterministic* bytes
 * so the service is runnable and the saga's flow is exercised end to end; unit
 * tests inject their own fake builder and never touch this file.
 *
 * Determinism is the load-bearing property: `build` is a pure function of its
 * inputs, so after a crash the saga rebuilds the identical unsigned tx and the
 * idempotent (same-key) sign request returns the same signature.
 */
export class DefaultTxBuilder implements TxBuilder {
  constructor(
    /** Omnibus hot-custody address per chain (wallet-owned in prod). */
    private readonly hotAddressByChain: Record<string, string>,
  ) {}

  async build(input: BuildInput): Promise<BuiltTx> {
    const fromAddress = this.hotAddressByChain[input.chain] ?? `hot:${input.chain}`;
    const preimage = [
      input.chain,
      input.family,
      fromAddress,
      input.toAddress,
      input.amount.units,
      input.amount.asset,
      input.fee.units,
    ].join("|");
    const digest = createHash("sha256").update(preimage).digest();
    return {
      fromAddress,
      sighashes: [new Uint8Array(digest)], // EVM: exactly one sighash
      unsignedTx: new Uint8Array(Buffer.from(preimage, "utf8")),
    };
  }

  assemble(built: BuiltTx, signatures: Signature[]): string {
    const sig = signatures
      .map((s) => Buffer.concat([Buffer.from(s.r), Buffer.from(s.s), Buffer.from([s.v & 0xff])]).toString("hex"))
      .join("");
    return `0x${Buffer.from(built.unsignedTx).toString("hex")}${sig}`;
  }
}
