import { GrpcError, GrpcStatus } from "./errors.js";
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
} from "./ledger.js";
import type {
  SigningClient,
  SignRequest,
  SignResponse,
  AsyncRequestRef,
  KeyTier,
} from "./signing.js";

/**
 * A dependency-free gRPC client that speaks the Connect protocol's JSON variant
 * over `fetch`.
 *
 * In CI, `buf generate` (buf.gen.yaml) produces the strongly-typed connect-es
 * clients from the protos, and these classes would adapt those generated clients
 * to the LedgerClient/SigningClient interfaces the saga depends on. Offline, this
 * implementation calls the same Connect endpoints directly with proto-JSON, which
 * keeps the service runnable and type-correct without the generated package — and,
 * crucially, the saga doesn't care which one is wired, because it only sees the
 * interface. Tests inject in-memory fakes and never reach this file at all.
 *
 * Connect unary call: POST {base}/{package}.{Service}/{Method}, JSON body in/out;
 * an error is a non-2xx with `{ code, message }`, where `code` is a Connect status
 * string we map back onto the canonical gRPC status set.
 */

const CONNECT_CODE: Record<string, GrpcStatus> = {
  canceled: GrpcStatus.CANCELLED,
  unknown: GrpcStatus.UNKNOWN,
  invalid_argument: GrpcStatus.INVALID_ARGUMENT,
  deadline_exceeded: GrpcStatus.DEADLINE_EXCEEDED,
  not_found: GrpcStatus.NOT_FOUND,
  already_exists: GrpcStatus.ALREADY_EXISTS,
  permission_denied: GrpcStatus.PERMISSION_DENIED,
  resource_exhausted: GrpcStatus.RESOURCE_EXHAUSTED,
  failed_precondition: GrpcStatus.FAILED_PRECONDITION,
  aborted: GrpcStatus.ABORTED,
  out_of_range: GrpcStatus.OUT_OF_RANGE,
  unimplemented: GrpcStatus.UNIMPLEMENTED,
  internal: GrpcStatus.INTERNAL,
  unavailable: GrpcStatus.UNAVAILABLE,
  data_loss: GrpcStatus.DATA_LOSS,
  unauthenticated: GrpcStatus.UNAUTHENTICATED,
};

async function unary<TResp>(baseUrl: string, fqMethod: string, body: unknown): Promise<TResp> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl}/${fqMethod}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    // Transport fault: model as UNAVAILABLE so the caller's retry policy applies.
    throw new GrpcError(GrpcStatus.UNAVAILABLE, `transport error calling ${fqMethod}: ${String(err)}`);
  }
  if (res.ok) return (await res.json()) as TResp;

  const errBody = (await res.json().catch(() => ({}))) as {
    code?: string;
    message?: string;
    details?: Record<string, string>;
  };
  const code = CONNECT_CODE[errBody.code ?? ""] ?? GrpcStatus.UNKNOWN;
  throw new GrpcError(code, errBody.message ?? `RPC ${fqMethod} failed (${res.status})`, errBody.details ?? {});
}

const b64 = (u8: Uint8Array): string => Buffer.from(u8).toString("base64");
const unb64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "base64"));

const TIER_TO_PROTO: Record<KeyTier, string> = {
  hot: "KEY_TIER_HOT",
  warm: "KEY_TIER_WARM",
  cold: "KEY_TIER_COLD",
};
const PROTO_TO_TIER: Record<string, KeyTier> = {
  KEY_TIER_HOT: "hot",
  KEY_TIER_WARM: "warm",
  KEY_TIER_COLD: "cold",
};

export class ConnectLedgerClient implements LedgerClient {
  private static readonly SVC = "cryptorails.ledger.v1.LedgerService";
  constructor(private readonly baseUrl: string) {}

  postTransaction(req: PostTransactionRequest): Promise<PostTransactionResponse> {
    return unary(this.baseUrl, `${ConnectLedgerClient.SVC}/PostTransaction`, req);
  }
  reserve(req: ReserveRequest): Promise<ReserveResponse> {
    return unary(this.baseUrl, `${ConnectLedgerClient.SVC}/Reserve`, req);
  }
  commitReservation(req: CommitReservationRequest): Promise<CommitReservationResponse> {
    return unary(this.baseUrl, `${ConnectLedgerClient.SVC}/CommitReservation`, req);
  }
  releaseReservation(req: ReleaseReservationRequest): Promise<ReleaseReservationResponse> {
    return unary(this.baseUrl, `${ConnectLedgerClient.SVC}/ReleaseReservation`, req);
  }
}

export class ConnectSigningClient implements SigningClient {
  private static readonly SVC = "cryptorails.signing.v1.SigningService";
  constructor(private readonly baseUrl: string) {}

  private encode(req: SignRequest): unknown {
    return {
      idempotencyKey: req.idempotencyKey,
      tier: TIER_TO_PROTO[req.tier],
      family: req.family === "evm" ? "CHAIN_FAMILY_EVM" : "CHAIN_FAMILY_UTXO",
      chain: req.chain,
      fromAddress: req.fromAddress,
      toAddress: req.toAddress,
      amountMinor: req.amountMinor,
      asset: req.asset,
      maxFeeMinor: req.maxFeeMinor,
      sighashes: req.sighashes.map(b64),
      unsignedTx: b64(req.unsignedTx),
      context: req.context,
    };
  }

  async sign(req: SignRequest): Promise<SignResponse> {
    const raw = await unary<{
      signatures?: { r?: string; s?: string; v?: number; inputIndex?: number }[];
      approvalId?: string;
    }>(this.baseUrl, `${ConnectSigningClient.SVC}/Sign`, this.encode(req));
    return {
      signatures: (raw.signatures ?? []).map((sig) => ({
        r: unb64(sig.r ?? ""),
        s: unb64(sig.s ?? ""),
        v: sig.v ?? 0,
        inputIndex: sig.inputIndex ?? 0,
      })),
      approvalId: raw.approvalId ?? "",
    };
  }

  async requestApproval(req: SignRequest): Promise<AsyncRequestRef> {
    const raw = await unary<{ approvalId?: string; tier?: string }>(
      this.baseUrl,
      `${ConnectSigningClient.SVC}/RequestApproval`,
      this.encode(req),
    );
    return { approvalId: raw.approvalId ?? "", tier: PROTO_TO_TIER[raw.tier ?? ""] ?? req.tier };
  }
}
