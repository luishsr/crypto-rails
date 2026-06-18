import type {
  AsyncRequestRef,
  GetPolicyRequest,
  KeyTier,
  Policy,
  SignRequest,
  SignResponse,
  SigningHandlers,
} from "../grpc/signing.js";
import { SigningError, type GrpcStatus, type RejectionReason } from "./errors.js";
import { routeRequiredTier, reconcileTier, parseMinor, type TierConfig } from "./tier.js";
import { evaluatePolicy } from "./policy.js";
import type { FatFingerConfig } from "./fatFinger.js";
import type { PolicyProvider } from "./policyProvider.js";
import { ApprovalManager, type AuditEntry, type ApprovalRequest } from "./approvals.js";
import { dayBucket, type Clock } from "./clock.js";
import {
  fingerprintRequest,
  digestSighash,
  encodeSignatures,
  decodeSignatures,
} from "./fingerprint.js";
import type { CustodySigner } from "../custody/signer.js";
import type { VelocityStore } from "../io/velocityStore.js";
import type { IdempotencyStore, IdempotencyRecord } from "../io/idempotencyStore.js";
import type { KillSwitch } from "../io/killSwitch.js";
import type { NonceGuard } from "../io/nonceGuard.js";
import type { HistoryStore } from "../io/historyStore.js";
import {
  buildApprovalGrantedEvent,
  APPROVAL_GRANTED_TOPIC,
  type EventPublisher,
  type ApprovalGrantedInput,
} from "../io/publisher.js";
import type { Logger } from "../io/logger.js";

/** gRPC status for each hard rejection reason (the rest default to FAILED_PRECONDITION). */
const STATUS_BY_REASON: Partial<Record<RejectionReason, GrpcStatus>> = {
  PER_TX_CAP_EXCEEDED: "RESOURCE_EXHAUSTED",
  DAILY_VELOCITY_EXCEEDED: "RESOURCE_EXHAUSTED",
  DESTINATION_NOT_ALLOWLISTED: "PERMISSION_DENIED",
  TIER_DOWNGRADE: "INVALID_ARGUMENT",
  MALFORMED_REQUEST: "INVALID_ARGUMENT",
  GAS_SPIKE: "FAILED_PRECONDITION",
  FAT_FINGER_ABSURD_BOUND: "FAILED_PRECONDITION",
  FAT_FINGER_OUTLIER: "FAILED_PRECONDITION",
};

export interface Ttls {
  /** Idempotency cache lifetime (seconds). Outlive any plausible saga retry window. */
  idempotencySeconds: number;
  /** Daily velocity counter lifetime (seconds). ~2 days to cover UTC edges. */
  velocitySeconds: number;
  /** Nonce/sighash binding lifetime (seconds). Long: a payload must stay single-use. */
  nonceSeconds: number;
}

const DEFAULT_TTLS: Ttls = {
  idempotencySeconds: 7 * 24 * 60 * 60,
  velocitySeconds: 2 * 24 * 60 * 60,
  nonceSeconds: 30 * 24 * 60 * 60,
};

export interface SigningServiceDeps {
  tierConfig: TierConfig;
  policyProvider: PolicyProvider;
  /** One custody backend per tier: hot/warm → MPC, cold → HSM. */
  signers: Record<KeyTier, CustodySigner>;
  velocity: VelocityStore;
  idempotency: IdempotencyStore;
  killSwitch: KillSwitch;
  nonceGuard: NonceGuard;
  history: HistoryStore;
  approvals: ApprovalManager;
  publisher: EventPublisher;
  clock: Clock;
  logger: Logger;
  fatFinger: FatFingerConfig;
  /** Per-asset platform fee ceiling (gas-spike guard). Missing asset → effectively unbounded. */
  gasCeilingMinor: Record<string, string>;
  /** Producer identity stamped on emitted events. */
  producer: string;
  ttls?: Partial<Ttls>;
}

interface Prepared {
  effectiveTier: KeyTier;
  policy: Policy;
  decision: ReturnType<typeof evaluatePolicy>;
}

export interface OperatorApprovalResult {
  granted: boolean;
  approvers: string[];
  /** Present only once the quorum is reached and the signature is completed. */
  signatures?: SignResponse["signatures"];
}

/**
 * SigningService — the heart of the custody boundary. Implements the proto
 * SigningService (Sign / RequestApproval / GetPolicy) plus the operator-facing
 * `approve` and admin `engageKillSwitch`. Ordering of controls is itself a
 * security property and is fixed here:
 *
 *   kill-switch → idempotent replay → tier routing → pure policy → (queue | sign)
 *
 * and within signing:  nonce/anti-replay → atomic velocity reserve → sign → cache.
 */
export class SigningService implements SigningHandlers {
  private readonly ttls: Ttls;

  constructor(private readonly deps: SigningServiceDeps) {
    this.ttls = { ...DEFAULT_TTLS, ...deps.ttls };
  }

  // ---- proto SigningService.Sign -------------------------------------------
  async sign(req: SignRequest): Promise<SignResponse> {
    this.validateBasics(req);
    await this.assertNotHalted();

    const fingerprint = fingerprintRequest(req);

    // REPLAY fail-safe: a retried saga returns the SAME signature, never a new one.
    const cached = await this.deps.idempotency.get(req.idempotencyKey);
    if (cached) return this.replay(req, cached, fingerprint);

    const prepared = await this.prepare(req);
    const { effectiveTier, policy, decision } = prepared;

    if (decision.decision === "reject") {
      this.deps.approvals.recordRejection(req, effectiveTier, `${decision.reason}: ${decision.detail}`);
      this.deps.logger.warn("sign rejected", {
        idempotencyKey: req.idempotencyKey,
        reason: decision.reason,
        tier: effectiveTier,
      });
      throw this.rejectionToError(decision.reason, decision.detail);
    }

    if (decision.decision === "approval_required") {
      // Proto Sign semantics: WARM/COLD do NOT sign synchronously. We queue the
      // request and reject with FAILED_PRECONDITION carrying the approval_id.
      const approval = this.deps.approvals.open(req, effectiveTier, decision.requiredApprovals, fingerprint);
      this.deps.logger.info("sign queued for approval", {
        idempotencyKey: req.idempotencyKey,
        approvalId: approval.approvalId,
        tier: effectiveTier,
        requiredApprovals: decision.requiredApprovals,
      });
      throw new SigningError(
        "FAILED_PRECONDITION",
        "APPROVAL_REQUIRED",
        `tier ${effectiveTier} requires a quorum of ${decision.requiredApprovals} approvals`,
        { approvalId: approval.approvalId, tier: effectiveTier },
      );
    }

    // HOT, within automated policy → sign now.
    const resp = await this.complete(req, effectiveTier, policy, fingerprint, { kind: "auto" });
    this.deps.logger.info("signed (hot)", { idempotencyKey: req.idempotencyKey, tier: effectiveTier });
    return resp;
  }

  // ---- proto SigningService.RequestApproval --------------------------------
  async requestApproval(req: SignRequest): Promise<AsyncRequestRef> {
    this.validateBasics(req);
    await this.assertNotHalted();

    const fingerprint = fingerprintRequest(req);

    // Idempotent: if this request was already completed, hand back its audit handle.
    const cached = await this.deps.idempotency.get(req.idempotencyKey);
    if (cached) {
      if (cached.fingerprint !== fingerprint) throw this.replayMismatch(req.idempotencyKey);
      return { approvalId: cached.approvalId, tier: req.tier };
    }

    const { effectiveTier, policy, decision } = await this.prepare(req);
    if (decision.decision === "reject") {
      this.deps.approvals.recordRejection(req, effectiveTier, `${decision.reason}: ${decision.detail}`);
      throw this.rejectionToError(decision.reason, decision.detail);
    }

    const requiredApprovals =
      decision.decision === "approval_required"
        ? decision.requiredApprovals
        : Math.max(policy.requiredApprovals, 1);
    const approval = this.deps.approvals.open(req, effectiveTier, requiredApprovals, fingerprint);
    this.deps.logger.info("approval requested", {
      idempotencyKey: req.idempotencyKey,
      approvalId: approval.approvalId,
      tier: effectiveTier,
      requiredApprovals,
    });
    return { approvalId: approval.approvalId, tier: effectiveTier };
  }

  // ---- proto SigningService.GetPolicy --------------------------------------
  async getPolicy(req: GetPolicyRequest): Promise<Policy> {
    return this.deps.policyProvider.get(req);
  }

  // ---- operator-facing: apply one quorum approval --------------------------
  /**
   * Apply one operator's sign-off to a queued WARM/COLD request. When the quorum is
   * reached we COMPLETE the signature (idempotently) and emit
   * `signing.approval.granted` so the orchestrator's parked saga can proceed.
   */
  async approve(approvalId: string, operatorId: string): Promise<OperatorApprovalResult> {
    await this.assertNotHalted();
    const outcome = this.deps.approvals.approve(approvalId, operatorId);
    if (!outcome.quorumReached) {
      return { granted: false, approvers: [...outcome.approval.approvers] };
    }

    const a: ApprovalRequest = outcome.approval;
    const policy = this.deps.policyProvider.get({ asset: a.request.asset, tier: a.tier });
    // Completion is idempotent: a repeated approval after grant returns the cached
    // signature without re-signing or re-emitting.
    const resp = await this.complete(a.request, a.tier, policy, a.fingerprint, {
      kind: "approved",
      approvalId: a.approvalId,
    });

    if (outcome.newlyGranted) {
      // Emit the FACT that quorum approved this request (compliance + saga wake-up).
      const traceId = a.request.context["trace_id"];
      const input: ApprovalGrantedInput = {
        approvalId: a.approvalId,
        withdrawalId: a.idempotencyKey,
        tier: a.tier,
        approvers: [...a.approvers],
        ...(traceId ? { traceId } : {}),
      };
      const event = buildApprovalGrantedEvent(input, this.deps.clock, this.deps.producer);
      await this.deps.publisher.publish(APPROVAL_GRANTED_TOPIC, a.approvalId, event);
      this.deps.logger.info("approval granted", { approvalId, approvers: a.approvers.length, tier: a.tier });
    }

    return { granted: true, approvers: [...a.approvers], signatures: resp.signatures };
  }

  // ---- admin: break-glass kill switch --------------------------------------
  async engageKillSwitch(reason: string): Promise<void> {
    await this.deps.killSwitch.engage(reason);
    this.deps.logger.warn("KILL SWITCH ENGAGED", { reason });
  }
  async resetKillSwitch(): Promise<void> {
    await this.deps.killSwitch.reset();
    this.deps.logger.warn("kill switch reset");
  }

  getApproval(approvalId: string): ApprovalRequest | undefined {
    return this.deps.approvals.get(approvalId);
  }
  auditTrail(): readonly AuditEntry[] {
    return this.deps.approvals.auditTrail();
  }

  // ---- internals -----------------------------------------------------------

  private async assertNotHalted(): Promise<void> {
    if (await this.deps.killSwitch.isEngaged()) {
      const reason = await this.deps.killSwitch.reason();
      throw new SigningError("ABORTED", "KILL_SWITCH_ENGAGED", `signing globally halted: ${reason ?? "engaged"}`);
    }
  }

  private validateBasics(req: SignRequest): void {
    if (!req.idempotencyKey) {
      throw new SigningError("INVALID_ARGUMENT", "MALFORMED_REQUEST", "idempotency_key is required");
    }
    if (req.sighashes.length === 0) {
      throw new SigningError("INVALID_ARGUMENT", "MALFORMED_REQUEST", "at least one sighash is required");
    }
    if (req.family === "evm" && req.sighashes.length !== 1) {
      throw new SigningError("INVALID_ARGUMENT", "MALFORMED_REQUEST", "EVM requests carry exactly one sighash");
    }
  }

  /** Tier routing + pure policy evaluation. Throws on a tier-downgrade attempt. */
  private async prepare(req: SignRequest): Promise<Prepared> {
    const required = routeRequiredTier(req.amountMinor, req.asset, this.deps.tierConfig);
    const rec = reconcileTier(req.tier, required);
    if (!rec.ok) {
      throw new SigningError(
        "INVALID_ARGUMENT",
        "TIER_DOWNGRADE",
        `requested tier ${req.tier} is weaker than the required ${required} for this amount/asset`,
        { requiredTier: required },
      );
    }
    const effectiveTier = rec.effective;
    const policy = this.deps.policyProvider.get({ asset: req.asset, tier: effectiveTier });

    const userId = this.userId(req);
    const history = await this.deps.history.recent(userId, req.asset);
    const day = dayBucket(this.deps.clock.now());
    const dailyTotalBefore = (await this.deps.velocity.total(userId, req.asset, day)).toString();

    const decision = evaluatePolicy(
      {
        req,
        policy,
        effectiveTier,
        history,
        dailyTotalBefore,
        gasCeilingMinor: this.gasCeiling(req.asset),
      },
      this.deps.fatFinger,
    );
    return { effectiveTier, policy, decision };
  }

  /**
   * The signing critical section shared by the HOT path and approval completion.
   * Order matters: bind the nonce (anti-replay) → reserve velocity atomically →
   * sign → cache idempotently. On any failure after a reservation we COMPENSATE.
   */
  private async complete(
    req: SignRequest,
    tier: KeyTier,
    policy: Policy,
    fingerprint: string,
    opts: { kind: "auto" } | { kind: "approved"; approvalId: string },
  ): Promise<SignResponse> {
    // Idempotent short-circuit: never re-sign or re-reserve if already completed.
    const pre = await this.deps.idempotency.get(req.idempotencyKey);
    if (pre) return this.replay(req, pre, fingerprint);

    const userId = this.userId(req);
    const day = dayBucket(this.deps.clock.now());
    const amount = parseMinor(req.amountMinor);

    // Anti-replay: bind each sighash (which encodes the nonce) to this saga id.
    const digests = req.sighashes.map(digestSighash);
    const guard = await this.deps.nonceGuard.reserve(digests, req.idempotencyKey, this.ttls.nonceSeconds);
    if (!guard.ok) {
      throw new SigningError(
        "ALREADY_EXISTS",
        "REPLAY_SIGHASH_REUSE",
        "this transaction payload was already authorised under a different request",
        guard.conflictDigest ? { conflictDigest: guard.conflictDigest } : {},
      );
    }

    // Atomic daily-velocity reservation (authoritative; the pure check was a fence).
    const cap = parseMinor(policy.maxDailyMinor);
    const reservation = await this.deps.velocity.reserve(
      userId,
      req.asset,
      day,
      amount,
      cap,
      this.ttls.velocitySeconds,
    );
    if (!reservation.ok) {
      throw new SigningError(
        "RESOURCE_EXHAUSTED",
        "DAILY_VELOCITY_EXCEEDED",
        `daily velocity cap ${cap} would be exceeded (current ${reservation.total})`,
      );
    }

    try {
      const signatures = this.signerFor(tier).sign(req.sighashes, req.family);
      const approvalId =
        opts.kind === "auto" ? this.deps.approvals.recordAutoApproval(req, tier) : opts.approvalId;

      const record: IdempotencyRecord = {
        fingerprint,
        signatures: encodeSignatures(signatures),
        approvalId,
      };
      const stored = await this.deps.idempotency.putIfAbsent(
        req.idempotencyKey,
        record,
        this.ttls.idempotencySeconds,
      );

      if (stored.fingerprint !== fingerprint) {
        // A concurrent DIFFERENT payload won the race under the same key.
        await this.deps.velocity.release(userId, req.asset, day, amount);
        throw this.replayMismatch(req.idempotencyKey);
      }
      if (stored !== record) {
        // A concurrent IDENTICAL request already cached a signature → undo our
        // (now redundant) velocity reservation so the day isn't double-counted.
        await this.deps.velocity.release(userId, req.asset, day, amount);
      }

      // Update the fat-finger baseline (best-effort; never blocks the signature).
      await this.deps.history.record(userId, req.asset, req.amountMinor);
      return { signatures: decodeSignatures(stored.signatures), approvalId: stored.approvalId };
    } catch (err) {
      await this.deps.velocity.release(userId, req.asset, day, amount);
      throw err;
    }
  }

  private replay(req: SignRequest, cached: IdempotencyRecord, fingerprint: string): SignResponse {
    if (cached.fingerprint !== fingerprint) throw this.replayMismatch(req.idempotencyKey);
    return { signatures: decodeSignatures(cached.signatures), approvalId: cached.approvalId };
  }

  private replayMismatch(key: string): SigningError {
    // The DANGEROUS replay: same idempotency key, different transaction. Refusing
    // this is what stops a reused saga id from extracting a signature at a new nonce.
    return new SigningError(
      "ALREADY_EXISTS",
      "REPLAY_PAYLOAD_MISMATCH",
      `idempotency key ${key} was already used for a different transaction; refusing to re-sign`,
    );
  }

  private rejectionToError(reason: RejectionReason, detail: string): SigningError {
    return new SigningError(STATUS_BY_REASON[reason] ?? "FAILED_PRECONDITION", reason, detail);
  }

  private signerFor(tier: KeyTier): CustodySigner {
    return this.deps.signers[tier];
  }

  private gasCeiling(asset: string): string {
    // Missing asset → effectively unbounded ceiling (the per-tx/daily caps still
    // apply). Operators should configure a real ceiling per supported asset.
    return this.deps.gasCeilingMinor[asset] ?? "9".repeat(40);
  }

  private userId(req: SignRequest): string {
    return req.context["user_id"] ?? req.fromAddress;
  }
}
