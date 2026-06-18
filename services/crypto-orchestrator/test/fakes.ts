import type {
  LedgerClient,
  PostTransactionRequest,
  PostTransactionResponse,
  ReserveRequest,
  ReserveResponse,
  CommitReservationRequest,
  CommitReservationResponse,
  ReleaseReservationRequest,
  ReleaseReservationResponse,
} from "../src/grpc/ledger.js";
import type {
  SigningClient,
  SignRequest,
  SignResponse,
  AsyncRequestRef,
} from "../src/grpc/signing.js";
import { GrpcError, GrpcStatus } from "../src/grpc/errors.js";
import type { GasOracleClient, FeeQuoteRequest, FeeQuote } from "../src/io/gasOracle.js";
import type { Broadcaster, BroadcastResult } from "../src/io/broadcaster.js";
import type { WithdrawalEventEmitter, EmitMeta } from "../src/io/publisher.js";
import type { TxBuilder, BuiltTx, BuildInput } from "../src/core/txBuilder.js";
import type { Clock } from "../src/core/clock.js";
import type { Money } from "../src/core/money.js";

export const eth = (units: string): Money => ({ asset: "ETH", units, scale: 18 });

export const fixedClock: Clock = { now: () => new Date("2026-06-16T00:00:00.000Z") };

/**
 * Records every ledger call and DEDUPES on idempotency key / reservation, exactly
 * like the real ledger — which is what lets the redelivery test prove "side effect
 * happens once" rather than merely "method called once".
 */
export class FakeLedger implements LedgerClient {
  readonly posts: PostTransactionRequest[] = [];
  readonly reserves: ReserveRequest[] = [];
  readonly commits: CommitReservationRequest[] = [];
  readonly releases: ReleaseReservationRequest[] = [];
  private readonly postedKeys = new Map<string, string>();
  private readonly reservedKeys = new Map<string, string>();
  private readonly committed = new Set<string>();
  private readonly released = new Set<string>();
  private seq = 0;

  /** Distinct (idempotency-deduped) posts — the true side-effect count. */
  get uniquePosts(): number {
    return this.postedKeys.size;
  }
  get uniqueReserves(): number {
    return this.reservedKeys.size;
  }

  async postTransaction(req: PostTransactionRequest): Promise<PostTransactionResponse> {
    this.posts.push(req);
    const replay = this.postedKeys.has(req.idempotencyKey);
    if (!replay) this.postedKeys.set(req.idempotencyKey, `txn-${++this.seq}`);
    return {
      transactionId: this.postedKeys.get(req.idempotencyKey) as string,
      idempotentReplay: replay,
      postedAt: "2026-06-16T00:00:00.000Z",
    };
  }

  async reserve(req: ReserveRequest): Promise<ReserveResponse> {
    this.reserves.push(req);
    if (!this.reservedKeys.has(req.idempotencyKey)) {
      this.reservedKeys.set(req.idempotencyKey, `rsv-${++this.seq}`);
    }
    return { reservationId: this.reservedKeys.get(req.idempotencyKey) as string };
  }

  async commitReservation(req: CommitReservationRequest): Promise<CommitReservationResponse> {
    this.commits.push(req);
    this.committed.add(req.reservationId);
    return { transactionId: `commit-${req.reservationId}` };
  }

  async releaseReservation(req: ReleaseReservationRequest): Promise<ReleaseReservationResponse> {
    this.releases.push(req);
    this.released.add(req.reservationId);
    return { transactionId: `release-${req.reservationId}` };
  }
}

export interface FakeSigningOpts {
  /** sign() throws FAILED_PRECONDITION (policy escalation) on every call. */
  failPrecondition?: boolean;
  /** sign() throws this hard error (e.g. policy rejection). */
  signError?: Error;
}

export class FakeSigning implements SigningClient {
  readonly signs: SignRequest[] = [];
  readonly approvals: SignRequest[] = [];
  constructor(private readonly opts: FakeSigningOpts = {}) {}

  async sign(req: SignRequest): Promise<SignResponse> {
    this.signs.push(req);
    if (this.opts.failPrecondition) {
      throw new GrpcError(GrpcStatus.FAILED_PRECONDITION, "approval required", { approval_id: "apr-esc" });
    }
    if (this.opts.signError) throw this.opts.signError;
    return {
      signatures: [{ r: new Uint8Array([1]), s: new Uint8Array([2]), v: 27, inputIndex: 0 }],
      approvalId: "apr-sync",
    };
  }

  async requestApproval(req: SignRequest): Promise<AsyncRequestRef> {
    this.approvals.push(req);
    return { approvalId: "apr-async", tier: req.tier };
  }
}

export class FakeGas implements GasOracleClient {
  readonly calls: FeeQuoteRequest[] = [];
  constructor(private readonly fee: Money) {}
  async estimateNetworkFee(req: FeeQuoteRequest): Promise<FeeQuote> {
    this.calls.push(req);
    return { fee: this.fee, detail: {} };
  }
}

export class FakeBroadcaster implements Broadcaster {
  readonly calls: { chain: string; signedTxHex: string }[] = [];
  constructor(private readonly opts: { throws?: boolean; txHash?: string } = {}) {}
  async broadcast(chain: string, signedTxHex: string): Promise<BroadcastResult> {
    this.calls.push({ chain, signedTxHex });
    if (this.opts.throws) throw new Error("node refused tx (nonce too low)");
    return { txHash: this.opts.txHash ?? "0xdeadbeef", nonceOrSequence: 7 };
  }
}

export class FakeEmitter implements WithdrawalEventEmitter {
  readonly broadcasts: { payload: unknown; meta: EmitMeta }[] = [];
  readonly faileds: { payload: { reason: string; detail: string }; meta: EmitMeta }[] = [];
  async withdrawalBroadcast(payload: unknown, meta: EmitMeta): Promise<void> {
    this.broadcasts.push({ payload, meta });
  }
  async withdrawalFailed(payload: { reason: string; detail: string }, meta: EmitMeta): Promise<void> {
    this.faileds.push({ payload, meta });
  }
}

export class FakeTxBuilder implements TxBuilder {
  readonly builds: BuildInput[] = [];
  async build(input: BuildInput): Promise<BuiltTx> {
    this.builds.push(input);
    return {
      fromAddress: "0xHOT",
      sighashes: [new Uint8Array([9, 9, 9])],
      unsignedTx: new Uint8Array([1, 2, 3]),
    };
  }
  assemble(): string {
    return "0xsigned";
  }
}
