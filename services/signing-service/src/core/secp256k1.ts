import { randomBytes } from "node:crypto";

/**
 * secp256k1 scalar-field arithmetic + Shamir Secret Sharing over the curve order.
 *
 * This module exists to make the MPC signer's THRESHOLD structure real and
 * inspectable: a private key is split into `n` shares such that any `t` of them
 * reconstruct it and any `t-1` reveal nothing. That is the mathematical heart of
 * a t-of-n custody scheme.
 *
 * ⚠️ SIMULATION BOUNDARY: a production MPC cluster (GG20 / CMP / DKLs) NEVER
 * reconstructs the full key — the parties run an interactive protocol (MtA, ZK
 * proofs of correctness, identifiable abort) and emit a signature while each
 * share stays on its own HSM-backed node. Here we Shamir-reconstruct in-process
 * purely to PRODUCE A REAL secp256k1 SIGNATURE from the shares, so the share/
 * threshold mechanics are demonstrable end-to-end without shipping a real MPC
 * stack. The split/threshold math below is genuine; the "all on one machine"
 * reconstruction is the illustrative shortcut.
 */

/** The order of the secp256k1 group G (number of valid private keys). */
export const SECP256K1_N =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** Strictly-positive modulo (BigInt `%` keeps the sign of the dividend). */
export function mod(a: bigint, m: bigint = SECP256K1_N): bigint {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

/** Modular inverse via the extended Euclidean algorithm; throws if non-invertible. */
export function modInverse(a: bigint, m: bigint = SECP256K1_N): bigint {
  let [old_r, r] = [mod(a, m), m];
  let [old_s, s] = [1n, 0n];
  while (r !== 0n) {
    const q = old_r / r;
    [old_r, r] = [r, old_r - q * r];
    [old_s, s] = [s, old_s - q * s];
  }
  if (old_r !== 1n) throw new Error("element is not invertible (gcd != 1)");
  return mod(old_s, m);
}

export interface Share {
  /** x-coordinate (the share index, 1..n; x=0 is the secret itself). */
  x: bigint;
  /** y = P(x) where P is the secret-sharing polynomial. */
  y: bigint;
}

/** Uniform scalar in [0, SECP256K1_N) using a CSPRNG. */
export function randomScalar(rng: () => Buffer = () => randomBytes(32)): bigint {
  // Rejection-free reduction is biased; for a simulation we reduce mod n, which is
  // fine here (coefficients are blinding, not keys). Real key-gen uses rejection.
  return mod(bytesToBigint(rng()));
}

/**
 * Split `secret` into `n` shares with reconstruction threshold `t` (t-of-n).
 * Builds a random polynomial P of degree t-1 with P(0) = secret over GF(n), then
 * evaluates it at x = 1..n. Knowing fewer than t points leaves P(0) information-
 * theoretically hidden.
 */
export function splitSecret(
  secret: bigint,
  n: number,
  t: number,
  rng: () => bigint = () => randomScalar(),
): Share[] {
  if (t < 1 || t > n) throw new Error(`invalid threshold: need 1 <= t(${t}) <= n(${n})`);
  // coeffs[0] is the secret; coeffs[1..t-1] are random blinding factors.
  const coeffs: bigint[] = [mod(secret)];
  for (let i = 1; i < t; i++) coeffs.push(rng());

  const shares: Share[] = [];
  for (let xi = 1; xi <= n; xi++) {
    const x = BigInt(xi);
    let y = 0n;
    let xPow = 1n;
    for (const c of coeffs) {
      y = mod(y + c * xPow);
      xPow = mod(xPow * x);
    }
    shares.push({ x, y });
  }
  return shares;
}

/**
 * Reconstruct P(0) (the secret) from any `t` shares via Lagrange interpolation
 * over GF(n). This is the step a real MPC protocol deliberately avoids — see the
 * SIMULATION BOUNDARY note at the top of the file.
 */
export function reconstructSecret(shares: Share[]): bigint {
  if (shares.length === 0) throw new Error("no shares provided");
  // Reject duplicate x-coordinates: they break the interpolation (div by zero).
  const xs = new Set(shares.map((s) => s.x.toString()));
  if (xs.size !== shares.length) throw new Error("duplicate share indices");

  let secret = 0n;
  for (let i = 0; i < shares.length; i++) {
    const si = shares[i]!;
    let num = 1n;
    let den = 1n;
    for (let j = 0; j < shares.length; j++) {
      if (i === j) continue;
      const sj = shares[j]!;
      // Lagrange basis at x=0: product of (0 - xj) / (xi - xj).
      num = mod(num * mod(-sj.x));
      den = mod(den * mod(si.x - sj.x));
    }
    secret = mod(secret + si.y * num * modInverse(den));
  }
  return secret;
}

export function bytesToBigint(b: Uint8Array): bigint {
  let v = 0n;
  for (const byte of b) v = (v << 8n) | BigInt(byte);
  return v;
}

/** Big-endian fixed-width encoding (32 bytes for a secp256k1 scalar). */
export function bigintToBytes(v: bigint, width = 32): Buffer {
  const out = Buffer.alloc(width);
  let x = v;
  for (let i = width - 1; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}
