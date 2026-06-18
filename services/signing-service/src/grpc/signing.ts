/**
 * Hand-written TypeScript mirror of `proto/signing/v1/signing.proto`
 * (cryptorails.signing.v1.SigningService). In CI these types + a connect-es
 * server stub are GENERATED from the proto via `buf generate`; we hand-write the
 * same shapes here so the service is fully testable without the codegen
 * toolchain and so the gRPC transport is a thin adapter over a pure handler.
 *
 * Enums collapse to string unions to match the rest of the TS codebase
 * (`crypto-orchestrator`, `@crypto-rails/events`): hot/warm/cold and evm/utxo.
 */

export type KeyTier = "hot" | "warm" | "cold";
export type ChainFamily = "evm" | "utxo";

/** Total order over tiers by blast radius. hot < warm < cold. */
export const TIER_RANK: Readonly<Record<KeyTier, number>> = { hot: 0, warm: 1, cold: 2 };

export function tierRank(t: KeyTier): number {
  return TIER_RANK[t];
}

/** The higher-blast-radius (more restrictive) of two tiers. */
export function maxTier(a: KeyTier, b: KeyTier): KeyTier {
  return tierRank(a) >= tierRank(b) ? a : b;
}

// ---- Messages (proto field names mapped to camelCase) -----------------------

export interface SignRequest {
  /** Saga id. Replay with this key returns the SAME signature, never a new one. */
  idempotencyKey: string;
  tier: KeyTier;
  family: ChainFamily;
  chain: string; // "ethereum", "polygon", "bitcoin", ...
  fromAddress: string;
  toAddress: string;
  amountMinor: string; // decimal minor-unit string; never a float (overview.md #1)
  asset: string;
  maxFeeMinor: string; // gas-spike guard ceiling pre-authorized by the caller
  /** One sighash (the exact 32 bytes to be signed) per UTXO input; EVM sends one. */
  sighashes: Uint8Array[];
  /** Full serialised unsigned txn, kept verbatim in the immutable audit log. */
  unsignedTx: Uint8Array;
  /** user_id, geo, device, risk_score — context the policy engine reasons over. */
  context: Record<string, string>;
}

export interface Signature {
  r: Uint8Array;
  s: Uint8Array;
  v: number; // recovery id (EVM, 27/28-style parity); 0 for UTXO inputs
  inputIndex: number;
}

export interface SignResponse {
  signatures: Signature[]; // one per sighash, in request order
  approvalId: string; // audit handle into the append-only approvals log
}

export interface AsyncRequestRef {
  approvalId: string;
  tier: KeyTier;
}

export interface Policy {
  asset: string;
  tier: KeyTier;
  maxPerTxMinor: string;
  maxDailyMinor: string;
  requiredApprovals: number; // dual-control: >=2 for warm, ceremony quorum for cold
  destinationAllowlist: string[]; // empty = any (user self-withdrawals)
  requireAllowlist: boolean;
}

export interface GetPolicyRequest {
  asset: string;
  tier: KeyTier;
}

/**
 * The transport-agnostic service contract. The connect-es gRPC server, the local
 * HTTP shim and the tests all call THIS. Note the proto semantics encoded in the
 * doc comments: Sign throws FAILED_PRECONDITION (carrying an approval_id) for any
 * request that needs human quorum.
 */
export interface SigningHandlers {
  /**
   * Synchronous path. Succeeds for HOT within automated policy. For WARM/COLD it
   * rejects with a `FAILED_PRECONDITION` SigningError whose details carry the
   * `approvalId`; the caller then awaits `signing.approval.granted` and re-calls
   * Sign, which now returns the completed signature from the idempotency cache.
   */
  sign(req: SignRequest): Promise<SignResponse>;

  /** Explicitly queue a human-quorum request; resolution arrives over Kafka. */
  requestApproval(req: SignRequest): Promise<AsyncRequestRef>;

  getPolicy(req: GetPolicyRequest): Promise<Policy>;
}
