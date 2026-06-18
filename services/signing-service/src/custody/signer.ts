import { generateKeyPairSync, sign as nodeSign, createPublicKey, type KeyObject } from "node:crypto";
import type { ChainFamily, Signature } from "../grpc/signing.js";
import { SECP256K1_N, bytesToBigint, bigintToBytes } from "../core/secp256k1.js";

/**
 * The custody backend abstraction. Everything above this line (policy, tiers,
 * approvals) reasons about WHETHER to sign; a `CustodySigner` is the only thing
 * that knows HOW, and where the key lives. Two implementations:
 *   - MpcSigner  — online threshold-ECDSA (t-of-n shares across in-process nodes)
 *   - HsmSigner  — air-gapped key behind a (simulated) PKCS#11 boundary
 *
 * Both produce REAL, verifiable secp256k1 signatures via Node's `crypto`.
 */
export interface CustodySigner {
  readonly backend: "mpc-threshold-ecdsa" | "hsm-pkcs11";
  readonly keyId: string;
  /** secp256k1 public key (for verification + on-chain address derivation). */
  publicKey(): KeyObject;
  /** Sign each sighash in order. The key is fixed; service state lives elsewhere. */
  sign(sighashes: Uint8Array[], family: ChainFamily): Signature[];
}

export interface Secp256k1KeyMaterial {
  privateKey: KeyObject;
  publicKey: KeyObject;
  /** Raw 32-byte private scalar `d` (used by the MPC signer to Shamir-split). */
  scalar: bigint;
  /** base64url affine coordinates, needed to rebuild a key from a scalar. */
  x: string;
  y: string;
}

/** Generate a fresh secp256k1 keypair and expose the scalar for share-splitting. */
export function generateSecp256k1Key(): Secp256k1KeyMaterial {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const jwk = privateKey.export({ format: "jwk" }) as { d?: string; x?: string; y?: string };
  if (!jwk.d || !jwk.x || !jwk.y) throw new Error("failed to export secp256k1 jwk");
  return {
    privateKey,
    publicKey,
    scalar: bytesToBigint(Buffer.from(jwk.d, "base64url")),
    x: jwk.x,
    y: jwk.y,
  };
}

/**
 * The single ECDSA primitive shared by both backends.
 *
 * ⚠️ PREIMAGE NOTE: a production chain signer signs the 32-byte sighash DIRECTLY
 * (raw ECDSA, no inner hash) — that is how EVM/Bitcoin signatures recover. Node's
 * high-level ECDSA always applies an inner hash, so we sign `SHA-256(sighash)`.
 * The signature is a genuine, verifiable secp256k1 signature; only the exact
 * preimage differs from a real chain signature. We keep this one well-marked
 * shortcut rather than re-implementing curve point math (no home-rolled crypto).
 *
 * We DO apply two production-grade details:
 *   - `ieee-p1363` encoding to get fixed 32+32 byte (r,s) instead of DER, and
 *   - EIP-2 low-`s` normalisation (reject the malleable high-`s` twin).
 */
export function ecdsaSignDigest(key: KeyObject, digest: Uint8Array, family: ChainFamily): {
  r: Uint8Array;
  s: Uint8Array;
  v: number;
} {
  const raw = nodeSign("sha256", Buffer.from(digest), { key, dsaEncoding: "ieee-p1363" });
  const r = Uint8Array.from(raw.subarray(0, 32));
  let sBig = bytesToBigint(raw.subarray(32, 64));

  let parity = 0;
  if (sBig > SECP256K1_N / 2n) {
    sBig = SECP256K1_N - sBig; // low-s: the canonical, non-malleable representative
    parity ^= 1;
  }
  const s = Uint8Array.from(bigintToBytes(sBig, 32));

  // UTXO inputs carry v=0 (proto contract). For EVM, `v` is the recovery id; a
  // real signer derives it from the R point (27/28 + parity). We can't recover R
  // from Node's API, so we emit the parity-tracked placeholder and document it.
  const v = family === "utxo" ? 0 : 27 + parity;
  return { r, s, v };
}

/** Rebuild the public KeyObject from base64url affine coordinates. */
export function publicKeyFromCoords(x: string, y: string): KeyObject {
  return createPublicKey({ key: { kty: "EC", crv: "secp256k1", x, y }, format: "jwk" });
}

/** Assemble a single per-input Signature with the right index. */
export function toSignature(parts: { r: Uint8Array; s: Uint8Array; v: number }, inputIndex: number): Signature {
  return { r: parts.r, s: parts.s, v: parts.v, inputIndex };
}
