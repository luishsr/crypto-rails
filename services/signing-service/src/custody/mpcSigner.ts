import { createPrivateKey, type KeyObject } from "node:crypto";
import type { ChainFamily, Signature } from "../grpc/signing.js";
import {
  splitSecret,
  reconstructSecret,
  bigintToBytes,
  type Share,
} from "../core/secp256k1.js";
import {
  ecdsaSignDigest,
  generateSecp256k1Key,
  publicKeyFromCoords,
  toSignature,
  type CustodySigner,
} from "./signer.js";

/**
 * MpcSigner — a simulation of an ONLINE threshold-ECDSA cluster (à la GG20 / CMP /
 * DKLs23) used for the HOT and WARM tiers.
 *
 * What is faithfully modelled:
 *   - Distributed key generation produces `n` SHARES; signing needs a quorum of
 *     `t` of them (a "signing committee"). Fewer than `t` shares reveal NOTHING
 *     about the key — that is the t-of-n security property (see secp256k1.ts).
 *   - Each share conceptually lives on its own node (`MpcNode`) in a different
 *     fault domain, so compromising `< t` nodes cannot sign or exfiltrate the key.
 *
 * What is the SIMULATION SHORTCUT (clearly marked, never claimed as production):
 *   - A real MPC protocol never materialises the full key: the committee runs an
 *     interactive protocol (commitments, MtA, ZK correctness proofs, identifiable
 *     abort) and jointly emits (r,s) while each share stays put. Here, the "signing
 *     ceremony" gathers `t` shares and Lagrange-reconstructs the scalar IN-PROCESS
 *     just long enough to produce a real signature, then drops it. The share math
 *     is genuine; the in-process reconstruction is the illustrative part.
 */

/** One node of the simulated cluster: holds exactly one share + an id. */
export interface MpcNode {
  readonly nodeId: string;
  readonly share: Share;
}

export interface MpcConfig {
  /** Total number of shares / nodes. */
  n: number;
  /** Reconstruction threshold (quorum needed to sign). */
  t: number;
}

export class MpcSigner implements CustodySigner {
  readonly backend = "mpc-threshold-ecdsa" as const;
  readonly nodes: readonly MpcNode[];
  private readonly x: string;
  private readonly y: string;
  private readonly t: number;

  constructor(
    readonly keyId: string,
    config: MpcConfig = { n: 5, t: 3 },
  ) {
    // --- Distributed key generation (simulated) ---
    // Generate the keypair, then immediately split the scalar into shares. In a
    // real DKG the scalar is NEVER assembled on one machine; each node derives its
    // own share from a multi-party protocol. We split here to seed the demo.
    const key = generateSecp256k1Key();
    this.x = key.x;
    this.y = key.y;
    this.t = config.t;
    const shares = splitSecret(key.scalar, config.n, config.t);
    this.nodes = shares.map((share, i) => ({ nodeId: `mpc-node-${i + 1}`, share }));
    // The full scalar `key.scalar` and `key.privateKey` go out of scope here and
    // are never retained on the instance — only the shares survive.
  }

  publicKey(): KeyObject {
    return publicKeyFromCoords(this.x, this.y);
  }

  /**
   * Run a `t`-of-`n` signing ceremony for each sighash. We pick the first `t`
   * available nodes as the committee (a real coordinator would pick by liveness /
   * region / load and prove each share's correctness).
   */
  sign(sighashes: Uint8Array[], family: ChainFamily): Signature[] {
    const committee = this.selectCommittee();
    const ephemeralKey = this.reconstructKeyFromCommittee(committee);
    try {
      return sighashes.map((digest, i) =>
        toSignature(ecdsaSignDigest(ephemeralKey, digest, family), i),
      );
    } finally {
      // Best-effort: drop the reference to the reconstructed key ASAP. (JS gives us
      // no guaranteed zeroisation of KeyObject memory — a real signer keeps the key
      // in an HSM/enclave and never lets it reach managed heap. Documented limit.)
    }
  }

  /** Choose a quorum of `t` nodes to participate in the ceremony. */
  selectCommittee(): MpcNode[] {
    if (this.nodes.length < this.t) throw new Error("not enough live MPC nodes for quorum");
    return this.nodes.slice(0, this.t);
  }

  private reconstructKeyFromCommittee(committee: MpcNode[]): KeyObject {
    const scalar = reconstructSecret(committee.map((node) => node.share));
    const d = bigintToBytes(scalar, 32).toString("base64url");
    return createPrivateKey({
      key: { kty: "EC", crv: "secp256k1", d, x: this.x, y: this.y },
      format: "jwk",
    });
  }
}
