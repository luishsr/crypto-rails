import { ulid } from "ulid";
import type { KeyTier, SignRequest } from "../grpc/signing.js";
import { SigningError } from "./errors.js";
import type { Clock } from "./clock.js";

/**
 * The async approval workflow + the COMPLIANCE audit trail.
 *
 * WARM and COLD signing requests are never auto-completed: they are QUEUED as an
 * `ApprovalRequest` and require a quorum of DISTINCT, authorised operators to sign
 * off (dual-control). When the quorum is reached the manager flips the request to
 * `granted`; the service then completes the signature and emits
 * `signing.approval.granted` on Kafka.
 *
 * Everything that happens — auto-approval of a HOT tx, queuing, each operator
 * sign-off, the grant, and every rejection — is written to an APPEND-ONLY audit
 * log. The log has no update/delete surface by construction: it is the immutable
 * record a regulator or an incident responder reads to answer "who authorised this
 * movement of value, and why".
 */

export type ApprovalStatus = "pending" | "granted";

export interface ApprovalRequest {
  approvalId: string;
  idempotencyKey: string;
  tier: KeyTier;
  requiredApprovals: number;
  fingerprint: string;
  /** Snapshot of the exact request under review (immutable once queued). */
  request: SignRequest;
  /** Distinct operator ids who have approved, in order. */
  approvers: string[];
  status: ApprovalStatus;
  createdAt: string;
  grantedAt?: string;
}

export type AuditKind = "auto_approved" | "queued" | "approved" | "granted" | "rejected";

export interface AuditEntry {
  id: string;
  at: string;
  kind: AuditKind;
  idempotencyKey: string;
  tier: KeyTier;
  asset: string;
  amountMinor: string;
  toAddress: string;
  approvalId?: string;
  operatorId?: string;
  approvers?: string[];
  detail?: string;
}

/** Append-only audit log. Note the deliberately tiny surface: append + read only. */
export interface AuditLog {
  append(entry: Omit<AuditEntry, "id" | "at">): AuditEntry;
  list(): readonly AuditEntry[];
}

export class InMemoryAuditLog implements AuditLog {
  private readonly entries: AuditEntry[] = [];
  constructor(private readonly clock: Clock) {}

  append(entry: Omit<AuditEntry, "id" | "at">): AuditEntry {
    const full: AuditEntry = { id: ulid(), at: this.clock.now().toISOString(), ...entry };
    this.entries.push(full);
    return full;
  }
  // Returns a defensive copy; callers cannot reach in and mutate history.
  list(): readonly AuditEntry[] {
    return [...this.entries];
  }
}

/** Who is allowed to approve. In prod this is backed by an IdP + hardware tokens. */
export interface OperatorRegistry {
  isAuthorized(operatorId: string): boolean;
}

export class StaticOperatorRegistry implements OperatorRegistry {
  private readonly ids: Set<string>;
  constructor(operatorIds: readonly string[]) {
    this.ids = new Set(operatorIds);
  }
  isAuthorized(operatorId: string): boolean {
    return this.ids.has(operatorId);
  }
}

export interface ApprovalStore {
  get(approvalId: string): ApprovalRequest | undefined;
  save(req: ApprovalRequest): void;
}

export class InMemoryApprovalStore implements ApprovalStore {
  private readonly rows = new Map<string, ApprovalRequest>();
  get(approvalId: string): ApprovalRequest | undefined {
    const r = this.rows.get(approvalId);
    return r ? structuredClone(r) : undefined;
  }
  save(req: ApprovalRequest): void {
    this.rows.set(req.approvalId, structuredClone(req));
  }
}

export interface ApproveOutcome {
  quorumReached: boolean;
  /** True only on the single call that TRANSITIONS the request to granted. */
  newlyGranted: boolean;
  approval: ApprovalRequest;
}

export class ApprovalManager {
  constructor(
    private readonly store: ApprovalStore,
    private readonly operators: OperatorRegistry,
    private readonly audit: AuditLog,
    private readonly clock: Clock,
  ) {}

  /** Queue a WARM/COLD request for human quorum and write the audit entry. */
  open(req: SignRequest, tier: KeyTier, requiredApprovals: number, fingerprint: string): ApprovalRequest {
    const approvalId = ulid();
    const approval: ApprovalRequest = {
      approvalId,
      idempotencyKey: req.idempotencyKey,
      tier,
      requiredApprovals,
      fingerprint,
      request: structuredClone(req),
      approvers: [],
      status: "pending",
      createdAt: this.clock.now().toISOString(),
    };
    this.store.save(approval);
    this.audit.append({
      kind: "queued",
      idempotencyKey: req.idempotencyKey,
      tier,
      asset: req.asset,
      amountMinor: req.amountMinor,
      toAddress: req.toAddress,
      approvalId,
      detail: `queued for ${requiredApprovals}-of-N quorum`,
    });
    return approval;
  }

  get(approvalId: string): ApprovalRequest | undefined {
    return this.store.get(approvalId);
  }

  /** The immutable compliance trail (read-only copy). */
  auditTrail(): readonly AuditEntry[] {
    return this.audit.list();
  }

  /** Record an automated HOT approval (no human needed) and return its audit id. */
  recordAutoApproval(req: SignRequest, tier: KeyTier): string {
    return this.audit.append({
      kind: "auto_approved",
      idempotencyKey: req.idempotencyKey,
      tier,
      asset: req.asset,
      amountMinor: req.amountMinor,
      toAddress: req.toAddress,
      detail: "within automated HOT policy",
    }).id;
  }

  recordRejection(req: SignRequest, tier: KeyTier, reason: string): void {
    this.audit.append({
      kind: "rejected",
      idempotencyKey: req.idempotencyKey,
      tier,
      asset: req.asset,
      amountMinor: req.amountMinor,
      toAddress: req.toAddress,
      detail: reason,
    });
  }

  /**
   * Apply one operator's sign-off. Enforces dual-control: the operator must be
   * authorised and DISTINCT from prior approvers (you cannot reach quorum alone).
   * Idempotent on (approvalId, operatorId) and on an already-granted request.
   */
  approve(approvalId: string, operatorId: string): ApproveOutcome {
    const approval = this.store.get(approvalId);
    if (!approval) {
      throw new SigningError("INVALID_ARGUMENT", "APPROVAL_NOT_FOUND", `no approval ${approvalId}`);
    }
    if (!this.operators.isAuthorized(operatorId)) {
      throw new SigningError(
        "PERMISSION_DENIED",
        "UNKNOWN_OPERATOR",
        `operator ${operatorId} is not an authorised approver`,
        { approvalId },
      );
    }
    if (approval.status === "granted") {
      return { quorumReached: true, newlyGranted: false, approval }; // already done; idempotent
    }
    if (approval.approvers.includes(operatorId)) {
      return { quorumReached: false, newlyGranted: false, approval }; // operator can't double-count
    }

    approval.approvers.push(operatorId);
    this.audit.append({
      kind: "approved",
      idempotencyKey: approval.idempotencyKey,
      tier: approval.tier,
      asset: approval.request.asset,
      amountMinor: approval.request.amountMinor,
      toAddress: approval.request.toAddress,
      approvalId,
      operatorId,
      detail: `${approval.approvers.length}/${approval.requiredApprovals} approvals`,
    });

    const quorumReached = approval.approvers.length >= approval.requiredApprovals;
    if (quorumReached) {
      approval.status = "granted";
      approval.grantedAt = this.clock.now().toISOString();
      this.audit.append({
        kind: "granted",
        idempotencyKey: approval.idempotencyKey,
        tier: approval.tier,
        asset: approval.request.asset,
        amountMinor: approval.request.amountMinor,
        toAddress: approval.request.toAddress,
        approvalId,
        approvers: [...approval.approvers],
        detail: "quorum reached",
      });
    }
    this.store.save(approval);
    return { quorumReached, newlyGranted: quorumReached, approval };
  }
}
