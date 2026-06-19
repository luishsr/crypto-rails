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

  // Two error shapes are tolerated: the Connect/proto-JSON `{code,message}` and
  // the ledger/signing HTTP shims' `{error}` body. We also fall back to mapping
  // the HTTP status when neither is present (e.g. 404 -> UNIMPLEMENTED, 409 ->
  // FAILED_PRECONDITION) so the saga's retry/compensation policy still applies.
  const errBody = (await res.json().catch(() => ({}))) as {
    code?: string;
    message?: string;
    error?: string;
    details?: Record<string, string>;
  };
  const code =
    CONNECT_CODE[errBody.code ?? ""] ??
    STATUS_FOR_HTTP[res.status] ??
    GrpcStatus.UNKNOWN;
  const message = errBody.message ?? errBody.error ?? `RPC ${fqMethod} failed (${res.status})`;
  throw new GrpcError(code, message, errBody.details ?? {});
}

const STATUS_FOR_HTTP: Record<number, GrpcStatus> = {
  400: GrpcStatus.INVALID_ARGUMENT,
  404: GrpcStatus.UNIMPLEMENTED,
  409: GrpcStatus.FAILED_PRECONDITION,
  412: GrpcStatus.FAILED_PRECONDITION,
  429: GrpcStatus.RESOURCE_EXHAUSTED,
  500: GrpcStatus.INTERNAL,
  503: GrpcStatus.UNAVAILABLE,
};

const b64 = (u8: Uint8Array): string => Buffer.from(u8).toString("base64");
const unb64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "base64"));

export class ConnectLedgerClient implements LedgerClient {
  // The wire shape (camelCase fields + Money {asset,units,scale}) is identical to
  // the proto-JSON mapping; only the route framing differs from canonical Connect
  // (`/pkg.Service/Method`). ledger-core's offline transport exposes these
  // colon-suffixed REST routes, so we address them directly. Switching to a real
  // gRPC/Connect server is a one-line path change (see main.go TRANSPORT NOTE).
  constructor(private readonly baseUrl: string) {}

  postTransaction(req: PostTransactionRequest): Promise<PostTransactionResponse> {
    return unary(this.baseUrl, `v1/transactions:post`, req);
  }
  reserve(req: ReserveRequest): Promise<ReserveResponse> {
    return unary(this.baseUrl, `v1/reservations:reserve`, req);
  }
  commitReservation(req: CommitReservationRequest): Promise<CommitReservationResponse> {
    return unary(this.baseUrl, `v1/reservations:commit`, req);
  }
  releaseReservation(req: ReleaseReservationRequest): Promise<ReleaseReservationResponse> {
    return unary(this.baseUrl, `v1/reservations:release`, req);
  }
}

export class ConnectSigningClient implements SigningClient {
  constructor(private readonly baseUrl: string) {}

  // signing-service's HTTP shim validates lowercase enums ("hot"/"evm") with zod
  // and serves /v1/sign + /v1/requestApproval. We send the interface's native
  // lowercase tiers/families directly (no proto-enum-string transform), and bytes
  // cross as base64. r/s come back base64; v is the EVM recovery id (yParity).
  private encode(req: SignRequest): unknown {
    return {
      idempotencyKey: req.idempotencyKey,
      tier: req.tier,
      family: req.family,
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
    }>(this.baseUrl, `v1/sign`, this.encode(req));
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
      `v1/requestApproval`,
      this.encode(req),
    );
    const tier = (raw.tier === "hot" || raw.tier === "warm" || raw.tier === "cold")
      ? raw.tier
      : req.tier;
    return { approvalId: raw.approvalId ?? "", tier };
  }
}
