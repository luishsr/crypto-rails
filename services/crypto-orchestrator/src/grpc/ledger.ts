import type { Money } from "../core/money.js";

/**
 * Hand-written TypeScript mirror of `proto/ledger/v1/ledger.proto`
 * (cryptorails.ledger.v1.LedgerService).
 *
 * WHY hand-written when buf could generate it? In CI, `buf generate` (see
 * buf.gen.yaml) produces the connect-es client from the proto into `gen/`, and
 * grpc/connectClient.ts adapts that to this interface. But the *domain* must
 * depend on an interface it owns, not on generated transport code: that is what
 * lets the saga be unit-tested against an in-memory fake with zero network, and
 * what keeps a proto/codegen change from rippling into business logic. The shapes
 * below are the proto messages in camelCase (proto-JSON mapping), so the adapter
 * is a near-identity.
 */
export interface Posting {
  /** Account id; system/treasury accounts use deterministic ids ("sys:HOT:ETH"). */
  accountId: string;
  /** Signed: credit positive, debit negative (ADR-0005). Legs MUST net to zero. */
  amount: Money;
}

export interface PostTransactionRequest {
  /** Dedup anchor: replaying the same key returns the original txn (at-least-once). */
  idempotencyKey: string;
  reference: string;
  postings: Posting[];
  metadata: Record<string, string>;
}

export interface PostTransactionResponse {
  transactionId: string;
  idempotentReplay: boolean;
  postedAt: string; // RFC3339
}

export interface ReserveRequest {
  idempotencyKey: string;
  userAccountId: string;
  amount: Money; // principal
  maxNetworkFee: Money; // reserved alongside principal as a gas-spike guard
}

export interface ReserveResponse {
  reservationId: string;
}

export interface CommitReservationRequest {
  reservationId: string;
  actualNetworkFee: Money; // real gas paid; ledger refunds the unused remainder
  settlementReference: string; // on-chain tx hash
}

export interface CommitReservationResponse {
  transactionId: string;
}

export interface ReleaseReservationRequest {
  reservationId: string;
  reason: string;
}

export interface ReleaseReservationResponse {
  transactionId: string;
}

/**
 * The narrow ledger surface the orchestrator depends on. Every method is
 * idempotent on the ledger side (PostTransaction/Reserve on `idempotencyKey`,
 * Commit/Release on the reservation), which is the contract that makes the saga
 * safe under at-least-once redelivery and crash-restart.
 */
export interface LedgerClient {
  postTransaction(req: PostTransactionRequest): Promise<PostTransactionResponse>;
  reserve(req: ReserveRequest): Promise<ReserveResponse>;
  commitReservation(req: CommitReservationRequest): Promise<CommitReservationResponse>;
  releaseReservation(req: ReleaseReservationRequest): Promise<ReleaseReservationResponse>;
}
