/**
 * A transport-agnostic view of a gRPC / Connect error. The orchestrator's saga
 * logic must branch on a FEW status codes (notably FAILED_PRECONDITION, which the
 * signing service returns when a WARM/COLD request needs human approval), so we
 * model the canonical gRPC status set here rather than leaking a transport type
 * into the domain. The Connect-over-JSON client (grpc/connectClient.ts) maps the
 * wire error onto this; fakes throw it directly.
 */
export enum GrpcStatus {
  OK = 0,
  CANCELLED = 1,
  UNKNOWN = 2,
  INVALID_ARGUMENT = 3,
  DEADLINE_EXCEEDED = 4,
  NOT_FOUND = 5,
  ALREADY_EXISTS = 6,
  PERMISSION_DENIED = 7,
  RESOURCE_EXHAUSTED = 8,
  FAILED_PRECONDITION = 9,
  ABORTED = 10,
  OUT_OF_RANGE = 11,
  UNIMPLEMENTED = 12,
  INTERNAL = 13,
  UNAVAILABLE = 14,
  DATA_LOSS = 15,
  UNAUTHENTICATED = 16,
}

export class GrpcError extends Error {
  constructor(
    readonly code: GrpcStatus,
    message: string,
    /** Structured details the server attached (e.g. an approval_id). */
    readonly details: Record<string, string> = {},
  ) {
    super(message);
    this.name = "GrpcError";
  }
}

/** The signer's "this needs human approval / policy escalation" signal. */
export function isFailedPrecondition(err: unknown): err is GrpcError {
  return err instanceof GrpcError && err.code === GrpcStatus.FAILED_PRECONDITION;
}

/**
 * A retryable transport error (the call MIGHT have happened or not). Because
 * every command we issue is idempotent on a deterministic key, retrying these is
 * always safe; non-retryable codes (INVALID_ARGUMENT, FAILED_PRECONDITION) are a
 * decision, not a blip, and must be surfaced to the saga.
 */
export function isRetryable(err: unknown): boolean {
  if (!(err instanceof GrpcError)) return true; // unknown transport faults: retry
  return (
    err.code === GrpcStatus.UNAVAILABLE ||
    err.code === GrpcStatus.DEADLINE_EXCEEDED ||
    err.code === GrpcStatus.ABORTED ||
    err.code === GrpcStatus.RESOURCE_EXHAUSTED ||
    err.code === GrpcStatus.INTERNAL
  );
}
