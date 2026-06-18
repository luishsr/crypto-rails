import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { z } from "zod";
import type { SignRequest, SignResponse } from "../grpc/signing.js";
import { SigningService } from "../core/service.js";
import { SigningError, HTTP_FOR_STATUS } from "../core/errors.js";
import { encodeSignatures } from "../core/fingerprint.js";
import type { Logger } from "./logger.js";

/**
 * Local HTTP shim over the SigningService.
 *
 * IN PRODUCTION this surface is a connect-es gRPC server generated from
 * `signing.proto` and reachable only from the orchestrator on an isolated network
 * segment (overview.md: signing-service on :50052). The shim exists so the whole
 * service runs locally with `curl` and so the proto semantics (notably: Sign
 * returns 412/FAILED_PRECONDITION + an approval_id for WARM/COLD) are observable
 * without the codegen toolchain. Bytes cross as base64 (JSON has no byte type).
 */

const SignRequestBody = z.object({
  idempotencyKey: z.string().min(1),
  tier: z.enum(["hot", "warm", "cold"]),
  family: z.enum(["evm", "utxo"]),
  chain: z.string(),
  fromAddress: z.string(),
  toAddress: z.string(),
  amountMinor: z.string(),
  asset: z.string(),
  maxFeeMinor: z.string(),
  /** base64-encoded 32-byte sighashes; one per UTXO input, exactly one for EVM. */
  sighashes: z.array(z.string()).min(1),
  /** base64-encoded full unsigned tx (audit). */
  unsignedTx: z.string().default(""),
  context: z.record(z.string()).default({}),
});

const ApproveBody = z.object({ operatorId: z.string().min(1) });
const KillBody = z.object({ reason: z.string().min(1) });

function toSignRequest(body: z.infer<typeof SignRequestBody>): SignRequest {
  return {
    idempotencyKey: body.idempotencyKey,
    tier: body.tier,
    family: body.family,
    chain: body.chain,
    fromAddress: body.fromAddress,
    toAddress: body.toAddress,
    amountMinor: body.amountMinor,
    asset: body.asset,
    maxFeeMinor: body.maxFeeMinor,
    sighashes: body.sighashes.map((b64) => Uint8Array.from(Buffer.from(b64, "base64"))),
    unsignedTx: Uint8Array.from(Buffer.from(body.unsignedTx, "base64")),
    context: body.context,
  };
}

function encodeResponse(resp: SignResponse): unknown {
  return { signatures: encodeSignatures(resp.signatures), approvalId: resp.approvalId };
}

export function createSigningServer(service: SigningService, log: Logger): Server {
  return createServer((req, res) => {
    void handle(req, res, service).catch((err) => {
      if (err instanceof SigningError) return sendError(res, err);
      if (err instanceof z.ZodError) return sendJson(res, 400, { error: err.format() });
      log.error("unhandled request error", { err: String(err) });
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
    });
  });
}

async function handle(req: IncomingMessage, res: ServerResponse, service: SigningService): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const method = req.method ?? "GET";

  if (method === "GET" && path === "/health") return sendJson(res, 200, { status: "ok" });

  if (method === "POST" && path === "/v1/sign") {
    const body = SignRequestBody.parse(await readJson(req));
    const resp = await service.sign(toSignRequest(body));
    return sendJson(res, 200, encodeResponse(resp));
  }

  if (method === "POST" && path === "/v1/requestApproval") {
    const body = SignRequestBody.parse(await readJson(req));
    const ref = await service.requestApproval(toSignRequest(body));
    return sendJson(res, 200, ref);
  }

  // POST /v1/approvals/:id/approve
  const approveMatch = /^\/v1\/approvals\/([^/]+)\/approve$/.exec(path);
  if (method === "POST" && approveMatch) {
    const { operatorId } = ApproveBody.parse(await readJson(req));
    const result = await service.approve(approveMatch[1]!, operatorId);
    return sendJson(res, 200, {
      granted: result.granted,
      approvers: result.approvers,
      ...(result.signatures ? { signatures: encodeSignatures(result.signatures) } : {}),
    });
  }

  // GET /v1/approvals/:id
  const getApprovalMatch = /^\/v1\/approvals\/([^/]+)$/.exec(path);
  if (method === "GET" && getApprovalMatch) {
    const approval = service.getApproval(getApprovalMatch[1]!);
    if (!approval) return sendJson(res, 404, { error: "approval not found" });
    return sendJson(res, 200, { ...approval, request: undefined }); // don't echo raw payload
  }

  if (method === "GET" && path === "/v1/policy") {
    const asset = url.searchParams.get("asset");
    const tier = url.searchParams.get("tier");
    if (!asset || (tier !== "hot" && tier !== "warm" && tier !== "cold")) {
      return sendJson(res, 400, { error: "asset and tier(hot|warm|cold) required" });
    }
    return sendJson(res, 200, await service.getPolicy({ asset, tier }));
  }

  if (method === "GET" && path === "/v1/audit") {
    return sendJson(res, 200, { entries: service.auditTrail() });
  }

  if (method === "POST" && path === "/v1/admin/kill") {
    const { reason } = KillBody.parse(await readJson(req));
    await service.engageKillSwitch(reason);
    return sendJson(res, 200, { killSwitch: "engaged" });
  }
  if (method === "POST" && path === "/v1/admin/unkill") {
    await service.resetKillSwitch();
    return sendJson(res, 200, { killSwitch: "reset" });
  }

  sendJson(res, 404, { error: "not found" });
}

function sendError(res: ServerResponse, err: SigningError): void {
  sendJson(res, HTTP_FOR_STATUS[err.status], err.toWire());
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
