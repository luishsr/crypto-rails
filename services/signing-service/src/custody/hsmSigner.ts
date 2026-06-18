import type { KeyObject } from "node:crypto";
import type { ChainFamily, Signature } from "../grpc/signing.js";
import {
  ecdsaSignDigest,
  generateSecp256k1Key,
  toSignature,
  type CustodySigner,
} from "./signer.js";

/**
 * HsmSigner — a simulation of a PKCS#11 hardware security module, used for the
 * COLD tier (air-gapped, manual dual-control ceremony).
 *
 * The PKCS#11 mental model is preserved in the method names/comments below. In a
 * real deployment these map to Cryptoki calls against a FIPS 140-2 L3 device
 * (Luna / CloudHSM / YubiHSM): the private key object has CKA_EXTRACTABLE=false
 * and CKA_SENSITIVE=true, so it can NEVER leave the token — the host only ever
 * sends a digest in and gets (r,s) out.
 *
 * SIMULATION: we hold a Node KeyObject as the stand-in "token-resident" key and
 * never expose its scalar. The air-gap + human ceremony are enforced ONE LAYER UP
 * by the approval workflow (COLD always requires a quorum of operators); this
 * class is only the cryptographic device.
 */
export class HsmSigner implements CustodySigner {
  readonly backend = "hsm-pkcs11" as const;

  // The handle to the token-resident private key. Marked private + readonly to
  // mirror a non-extractable CKO_PRIVATE_KEY object: referenced, never exported.
  readonly #tokenKey: KeyObject;
  readonly #pub: KeyObject;

  constructor(
    readonly keyId: string,
    /** PKCS#11 CKA_LABEL the key would be found under via C_FindObjects. */
    readonly label = "cryptorails-cold-omnibus",
  ) {
    // C_GenerateKeyPair(CKM_EC_KEY_PAIR_GEN) inside the token. The scalar produced
    // by `generateSecp256k1Key()` is intentionally discarded — only the KeyObject
    // handle is retained, modelling a non-extractable key.
    const mat = generateSecp256k1Key();
    this.#tokenKey = mat.privateKey;
    this.#pub = mat.publicKey;
  }

  publicKey(): KeyObject {
    // C_GetAttributeValue(CKA_EC_POINT) — public material is always exportable.
    return this.#pub;
  }

  /**
   * Maps to: C_OpenSession → C_Login(CKU_USER, ceremony PIN) → C_FindObjects(by
   * CKA_LABEL) → for each input: C_SignInit(CKM_ECDSA, key) → C_Sign(digest).
   * The host never sees the key, only the resulting (r,s).
   */
  sign(sighashes: Uint8Array[], family: ChainFamily): Signature[] {
    return sighashes.map((digest, i) => toSignature(ecdsaSignDigest(this.#tokenKey, digest, family), i));
  }
}
