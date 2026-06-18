import { describe, it, expect } from "vitest";
import { randomBytes, verify } from "node:crypto";
import {
  splitSecret,
  reconstructSecret,
  randomScalar,
  modInverse,
  SECP256K1_N,
  mod,
} from "../src/core/secp256k1.js";
import { MpcSigner } from "../src/custody/mpcSigner.js";
import { HsmSigner } from "../src/custody/hsmSigner.js";
import type { CustodySigner } from "../src/custody/signer.js";

describe("secp256k1 scalar field + Shamir Secret Sharing", () => {
  it("modInverse is a true field inverse", () => {
    const a = randomScalar();
    expect(mod(a * modInverse(a))).toBe(1n);
  });

  it("any t shares reconstruct the secret; different t-subsets agree", () => {
    const secret = randomScalar();
    const shares = splitSecret(secret, 5, 3);

    expect(reconstructSecret([shares[0]!, shares[1]!, shares[2]!])).toBe(secret);
    expect(reconstructSecret([shares[2]!, shares[3]!, shares[4]!])).toBe(secret);
    expect(reconstructSecret([shares[0]!, shares[2]!, shares[4]!])).toBe(secret);
  });

  it("fewer than t shares do NOT reveal the secret", () => {
    const secret = randomScalar();
    const shares = splitSecret(secret, 5, 3);
    // Two of three needed shares interpolate to some unrelated scalar, not the key.
    const guess = reconstructSecret([shares[0]!, shares[1]!]);
    expect(guess).not.toBe(secret);
  });
});

function expectValidSecp256k1Signature(signer: CustodySigner): void {
  const digest = Uint8Array.from(randomBytes(32));
  const [sig] = signer.sign([digest], "evm");
  expect(sig).toBeDefined();
  const raw = Buffer.concat([Buffer.from(sig!.r), Buffer.from(sig!.s)]);
  // The signature must verify under the signer's public key (real ECDSA). Note we
  // verify over sha256(digest) to match the signer's documented preimage shortcut.
  const ok = verify("sha256", Buffer.from(digest), { key: signer.publicKey(), dsaEncoding: "ieee-p1363" }, raw);
  expect(ok).toBe(true);
  expect(sig!.v === 27 || sig!.v === 28).toBe(true); // EVM recovery-id parity
}

describe("custody backends produce REAL, verifiable signatures", () => {
  it("MpcSigner: a t-of-n ceremony yields a valid secp256k1 signature", () => {
    expectValidSecp256k1Signature(new MpcSigner("mpc-test", { n: 5, t: 3 }));
  });

  it("HsmSigner: the (simulated) PKCS#11 device yields a valid secp256k1 signature", () => {
    expectValidSecp256k1Signature(new HsmSigner("hsm-test"));
  });

  it("MpcSigner low-s normalisation: s is always in the lower half of the order", () => {
    const signer = new MpcSigner("mpc-lows", { n: 3, t: 2 });
    for (let i = 0; i < 8; i++) {
      const [sig] = signer.sign([Uint8Array.from(randomBytes(32))], "evm");
      let s = 0n;
      for (const b of sig!.s) s = (s << 8n) | BigInt(b);
      expect(s <= SECP256K1_N / 2n).toBe(true);
    }
  });

  it("UTXO signatures carry v=0 and one signature per input, in order", () => {
    const signer = new MpcSigner("mpc-utxo", { n: 3, t: 2 });
    const sighashes = [randomBytes(32), randomBytes(32), randomBytes(32)].map((b) => Uint8Array.from(b));
    const sigs = signer.sign(sighashes, "utxo");
    expect(sigs.map((s) => s.inputIndex)).toEqual([0, 1, 2]);
    expect(sigs.every((s) => s.v === 0)).toBe(true);
  });
});
