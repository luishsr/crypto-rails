import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { ProviderPool } from "./pool.js";
import { NoHealthyEndpointError } from "./pool.js";
import type { JsonRpcRequest } from "../core/types.js";
import type { Logger } from "./logger.js";

/**
 * The thin HTTP/JSON-RPC proxy the indexer and gas-oracle call (overview.md lists
 * node-gateway on :8081). Two routes:
 *
 *   POST /rpc/:chain   — proxy a JSON-RPC request to that chain's provider pool.
 *   GET  /health       — liveness + a per-endpoint breaker/quarantine snapshot,
 *                        the thing a load balancer and Grafana scrape.
 *
 * The proxy is deliberately dumb: all the intelligence (selection, hedging,
 * breaking) lives in the pool. This file is just transport + routing + error
 * mapping (no healthy upstream -> 503, which is the honest signal that lets the
 * caller back off rather than retry into a black hole).
 */
export function createGateway(pools: Map<string, ProviderPool>, log: Logger): Server {
  return createServer((req, res) => {
    void handle(req, res, pools, log).catch((err) => {
      log.error("unhandled request error", { err: String(err) });
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
    });
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  pools: Map<string, ProviderPool>,
  log: Logger,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, healthSnapshot(pools));
  }

  if (req.method === "POST" && url.pathname.startsWith("/rpc/")) {
    const chain = url.pathname.slice("/rpc/".length);
    const pool = pools.get(chain);
    if (!pool) return sendJson(res, 404, { error: `unknown chain "${chain}"` });

    const body = await readBody(req);
    let rpcReq: JsonRpcRequest;
    try {
      rpcReq = JSON.parse(body) as JsonRpcRequest;
    } catch {
      return sendJson(res, 400, jsonRpcError(null, -32700, "parse error"));
    }

    try {
      const result = await pool.request(rpcReq);
      return sendJson(res, 200, result);
    } catch (err) {
      if (err instanceof NoHealthyEndpointError) {
        // 503: every upstream is unusable. The honest answer; caller backs off.
        return sendJson(res, 503, jsonRpcError(rpcReq.id, -32000, err.message));
      }
      log.error("rpc proxy failure", { chain, method: rpcReq.method, err: String(err) });
      return sendJson(res, 502, jsonRpcError(rpcReq.id, -32603, "upstream error"));
    }
  }

  sendJson(res, 404, { error: "not found" });
}

/** Aggregated health for the LB/dashboards: degraded if any chain has 0 usable. */
function healthSnapshot(pools: Map<string, ProviderPool>): unknown {
  const now = Date.now();
  const chains = [...pools.values()].map((pool) => {
    const endpoints = pool.all.map((ep) => ({
      id: ep.cfg.id,
      tier: ep.cfg.tier,
      breaker: ep.breaker.current,
      quarantined: ep.quarantined,
      head: ep.lastHead,
      latencyMs: Math.round(ep.latency.value),
      errorRate: Number(ep.errorRate.value.toFixed(3)),
      usable: ep.breaker.canRequest(now) && !ep.quarantined,
    }));
    return { chain: pool.chain, healthy: endpoints.some((e) => e.usable), endpoints };
  });
  return { status: chains.every((c) => c.healthy) ? "ok" : "degraded", chains };
}

function jsonRpcError(id: JsonRpcRequest["id"], code: number, message: string): unknown {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
}
