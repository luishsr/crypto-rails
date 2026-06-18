/**
 * Every rejection from the signing service is a typed, mapped error. We carry BOTH
 * a gRPC status (so connect-es returns the right code to callers) and a stable,
 * machine-readable `reason` code (so the orchestrator can branch and so the audit
 * log records EXACTLY why value was or wasn't moved). Reasons are never vague:
 * "the policy said no" is useless in an incident; "DAILY_VELOCITY_EXCEEDED" is not.
 */

/** Subset of the canonical gRPC status codes we actually return. */
export type GrpcStatus =
  | "INVALID_ARGUMENT"
  | "FAILED_PRECONDITION"
  | "PERMISSION_DENIED"
  | "RESOURCE_EXHAUSTED"
  | "ALREADY_EXISTS"
  | "ABORTED"
  | "UNAVAILABLE"
  | "INTERNAL";

/** Maps cleanly onto HTTP for the local shim. */
export const HTTP_FOR_STATUS: Readonly<Record<GrpcStatus, number>> = {
  INVALID_ARGUMENT: 400,
  FAILED_PRECONDITION: 412,
  PERMISSION_DENIED: 403,
  RESOURCE_EXHAUSTED: 429,
  ALREADY_EXISTS: 409,
  ABORTED: 409,
  UNAVAILABLE: 503,
  INTERNAL: 500,
};

export type RejectionReason =
  | "KILL_SWITCH_ENGAGED"
  | "TIER_DOWNGRADE"
  | "PER_TX_CAP_EXCEEDED"
  | "DAILY_VELOCITY_EXCEEDED"
  | "DESTINATION_NOT_ALLOWLISTED"
  | "GAS_SPIKE"
  | "FAT_FINGER_ABSURD_BOUND"
  | "FAT_FINGER_OUTLIER"
  | "APPROVAL_REQUIRED"
  | "REPLAY_PAYLOAD_MISMATCH"
  | "REPLAY_SIGHASH_REUSE"
  | "UNKNOWN_OPERATOR"
  | "APPROVAL_NOT_FOUND"
  | "MALFORMED_REQUEST";

export interface SigningErrorDetails {
  /** Present when a request was queued for human quorum (proto Sign semantics). */
  approvalId?: string;
  /** Any structured context useful to the caller / on-call (no secrets). */
  [k: string]: unknown;
}

export class SigningError extends Error {
  constructor(
    readonly status: GrpcStatus,
    readonly reason: RejectionReason,
    message: string,
    readonly details: SigningErrorDetails = {},
  ) {
    super(message);
    this.name = "SigningError";
  }

  toWire(): { status: GrpcStatus; reason: RejectionReason; message: string; details: SigningErrorDetails } {
    return { status: this.status, reason: this.reason, message: this.message, details: this.details };
  }
}
