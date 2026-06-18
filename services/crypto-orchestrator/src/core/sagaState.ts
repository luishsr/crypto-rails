import type { Money } from "./money.js";
import type { ChainFamily, KeyTier } from "../grpc/signing.js";

/**
 * The persisted states of the withdrawal saga (Flow 2). The status IS the
 * recovery point: on restart or redelivery we load the row and resume from
 * exactly here, so the machine survives crashes and at-least-once redelivery.
 *
 *   requested ──Reserve──▶ reserved ──estimate+Sign──▶ signed ──broadcast──▶ broadcast
 *                              │                                                  │
 *                              │ (warm/cold: needs approval)            confirmed │ failed
 *                              ▼                                              │    │
 *                       awaiting_approval ──approval.granted──▶ (re-Sign)    ▼    ▼
 *                                                                        confirmed released
 *
 * `confirmed` and `released`/`failed` are terminal. Compensation (ReleaseReservation)
 * fires when a forward step fails after we have already reserved funds.
 */
export type WithdrawalStatus =
  | "requested"
  | "reserved"
  | "awaiting_approval"
  | "signed"
  | "broadcast"
  | "confirmed" // success terminal: reservation committed
  | "released" // failure terminal: reservation released (compensated)
  | "failed"; // failure terminal with no reservation to release

export interface SagaState {
  readonly withdrawalId: string;
  readonly userId: string;
  readonly chain: string;
  readonly family: ChainFamily;
  readonly asset: string;
  readonly toAddress: string;
  readonly amount: Money;
  readonly maxNetworkFee: Money;
  /** Resolved ledger account id for this user+asset (out-of-band provisioned). */
  readonly userAccountId: string;
  /** Custody tier chosen from the amount at request time. */
  readonly tier: KeyTier;
  readonly traceId: string;

  status: WithdrawalStatus;
  /** Set once Reserve succeeds; the handle Commit/Release act on. */
  reservationId?: string;
  /** Set once a WARM/COLD request is queued; correlates the approval event. */
  approvalId?: string;
  /** Flipped true by `signing.approval.granted`, which unblocks signing. */
  approvalGranted?: boolean;
  /** The expected network fee quoted by gas-oracle (cached so we estimate once). */
  estimatedFee?: Money;
  /** Set once the signer returns a signature. */
  signedTxHex?: string;
  /** Set once broadcast succeeds. */
  txHash?: string;
  /** Set on a terminal failure for observability. */
  failureReason?: string;

  /** Monotonic counter incremented every persisted transition (optimistic audit). */
  revision: number;
  updatedAt: string;
}

export const TERMINAL: ReadonlySet<WithdrawalStatus> = new Set<WithdrawalStatus>([
  "confirmed",
  "released",
  "failed",
]);

export function isTerminal(s: SagaState): boolean {
  return TERMINAL.has(s.status);
}

/**
 * Durable saga persistence. The implementation is Redis in prod (io/sagaStore.ts)
 * and in-memory in tests; the saga only sees this interface, so restart-safety is
 * a property of the *contract* (state survives the process), not of any one store.
 */
export interface SagaStore {
  load(withdrawalId: string): Promise<SagaState | null>;
  /** Create-if-absent: returns the existing row on a duplicate `withdrawal.requested`. */
  create(state: SagaState): Promise<SagaState>;
  save(state: SagaState): Promise<void>;
  /** Resolve the saga waiting on a given approval (for `signing.approval.granted`). */
  findByApproval(approvalId: string): Promise<SagaState | null>;
}
