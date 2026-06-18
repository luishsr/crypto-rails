import type { JsonRpcRequest, JsonRpcResponse } from "../core/types.js";

/**
 * The transport that actually hits a single upstream node URL. Abstracted behind
 * an interface so the pool's selection/hedging/breaker logic can be driven by a
 * fake in tests, and so a real deployment can swap fetch for an HTTP/2 keep-alive
 * agent without touching anything above it.
 */
export interface RpcTransport {
  call(url: string, req: JsonRpcRequest, signal: AbortSignal): Promise<JsonRpcResponse>;
}

/**
 * fetch-based JSON-RPC transport with a hard per-call timeout. A JSON-RPC error
 * object (`response.error`) is returned as a value, NOT thrown: a well-formed
 * "method not found" is a successful round trip and must not trip the endpoint's
 * circuit breaker. Only transport-level failures (timeout, 5xx, socket) throw.
 */
export class FetchRpcTransport implements RpcTransport {
  constructor(private readonly timeoutMs = 5_000) {}

  async call(url: string, req: JsonRpcRequest, signal: AbortSignal): Promise<JsonRpcResponse> {
    // Combine the caller's abort (hedge cancellation) with our own timeout.
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = AbortSignal.any([signal, timeout]);

    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
      signal: combined,
    });
    if (!res.ok) {
      // 429/5xx are infrastructure failures: throw so the breaker counts them.
      throw new Error(`upstream HTTP ${res.status}`);
    }
    return (await res.json()) as JsonRpcResponse;
  }
}
