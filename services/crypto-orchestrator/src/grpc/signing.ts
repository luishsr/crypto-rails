/**
 * Hand-written TypeScript mirror of `proto/signing/v1/signing.proto`
 * (cryptorails.signing.v1.SigningService). As with the ledger client, the
 * connect-es client is generated in CI; the saga depends on THIS interface so it
 * is testable with a fake signer and so a key-custody change never reaches into
 * orchestration. The signer owns keys AND policy: we express intent, it decides.
 */
export type KeyTier = "hot" | "warm" | "cold";
export type ChainFamily = "evm" | "utxo";

export interface SignRequest {
  /** Saga id; replay returns the same signature (idempotent). */
  idempotencyKey: string;
  tier: KeyTier;
  family: ChainFamily;
  chain: string;
  fromAddress: string;
  toAddress: string;
  amountMinor: string; // for policy caps + fat-finger checks
  asset: string;
  maxFeeMinor: string; // gas-spike guard: signer rejects if the tx fee exceeds this
  /** One sighash per UTXO input; EVM sends exactly one. */
  sighashes: Uint8Array[];
  /** Full serialised unsigned txn, for the signer's immutable audit log. */
  unsignedTx: Uint8Array;
  /** user_id, geo, device, risk_score — context the policy engine reasons over. */
  context: Record<string, string>;
}

export interface Signature {
  r: Uint8Array;
  s: Uint8Array;
  v: number; // recovery id (EVM); 0 for UTXO inputs
  inputIndex: number;
}

export interface SignResponse {
  signatures: Signature[]; // one per sighash, in order
  approvalId: string; // audit handle into the approvals log
}

export interface AsyncRequestRef {
  approvalId: string;
  tier: KeyTier;
}

export interface SigningClient {
  /**
   * Synchronous path. Succeeds for HOT within automated policy. For WARM/COLD it
   * throws FAILED_PRECONDITION with an `approval_id` in the error details until a
   * quorum/ceremony approves; the saga then awaits `signing.approval.granted` and
   * retries Sign (which now returns the signature).
   */
  sign(req: SignRequest): Promise<SignResponse>;

  /** Explicitly queue a human-quorum request; resolution arrives over Kafka. */
  requestApproval(req: SignRequest): Promise<AsyncRequestRef>;
}
