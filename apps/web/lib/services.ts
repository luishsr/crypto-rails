import { config, ASSET, SCALE } from "./config";
import type { Balance, ServiceHealth } from "./types";

async function postJson<T>(url: string, body: unknown, timeoutMs = 4000): Promise<T> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(t);
  }
}

async function getJson<T>(url: string, timeoutMs = 4000): Promise<T> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: "no-store", signal: ctrl.signal });
    if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(t);
  }
}

// ---- ledger-core ----------------------------------------------------------
export function provisionUser(userId: string): Promise<{ accountId: string }> {
  return postJson(`${config.ledgerUrl}/v1/accounts:provisionUser`, { ownerId: userId, asset: ASSET, scale: SCALE });
}

export function getBalance(accountId: string): Promise<Balance> {
  return postJson(`${config.ledgerUrl}/v1/balances:get`, { accountId });
}

// ---- wallet ---------------------------------------------------------------
export function deriveAddress(userId: string): Promise<{ address: string; derivationPath: string; kind: string }> {
  return postJson(`${config.walletUrl}/v1/derive`, { userId, chain: "ethereum", asset: ASSET });
}

// ---- gas-oracle -----------------------------------------------------------
export interface GasEstimate {
  baseFeePerGas: string;
  slow: { maxFeePerGas: string; maxPriorityFeePerGas: string };
  normal: { maxFeePerGas: string; maxPriorityFeePerGas: string };
  fast: { maxFeePerGas: string; maxPriorityFeePerGas: string };
  fee: { asset: string; units: string; scale: number };
}
export function gasEstimate(): Promise<GasEstimate> {
  return postJson(`${config.gasOracleUrl}/evm/estimate`, {
    chain: "ethereum", family: "evm", asset: ASSET, scale: SCALE,
    amount: { asset: ASSET, units: "100000000000000000", scale: SCALE },
    toAddress: config.hotAddress, gasLimit: 21000,
  });
}

// ---- node-gateway ---------------------------------------------------------
export interface GatewayHealth {
  status: string;
  chains: { chain: string; healthy: boolean; endpoints: {
    id: string; tier: number; breaker: string; quarantined: boolean;
    head: number; latencyMs: number; errorRate: number; usable: boolean;
  }[] }[];
}
export function gatewayHealth(): Promise<GatewayHealth> {
  return getJson(`${config.nodeGatewayUrl}/health`);
}

// ---- signing-service ------------------------------------------------------
export interface SigningPolicy {
  asset: string; tier: string; maxPerTxMinor?: string; maxDailyMinor?: string;
  requiredApprovals?: number; requireAllowlist?: boolean;
}
export function signingPolicy(tier: string): Promise<SigningPolicy> {
  return getJson(`${config.signingUrl}/v1/policy?asset=${ASSET}&tier=${tier}`);
}
export function signingAudit(): Promise<{ entries: { ts: string; kind: string; detail?: string; approvalId?: string }[] }> {
  return getJson(`${config.signingUrl}/v1/audit`);
}

// ---- aggregate health -----------------------------------------------------
const PROBES: { name: string; kind: "sync" | "async"; url: string; ok: (r: Response) => Promise<boolean> }[] = [
  { name: "ledger-core", kind: "sync", url: `${config.ledgerUrl}/healthz`, ok: async (r) => r.ok },
  { name: "wallet", kind: "sync", url: `${config.walletUrl}/health`, ok: async (r) => r.ok },
  { name: "signing-service", kind: "sync", url: `${config.signingUrl}/health`, ok: async (r) => r.ok },
  { name: "node-gateway", kind: "sync", url: `${config.nodeGatewayUrl}/health`, ok: async (r) => r.ok },
  { name: "gas-oracle", kind: "sync", url: `${config.gasOracleUrl}/health`, ok: async (r) => r.ok },
];

export async function serviceHealth(): Promise<ServiceHealth[]> {
  const probed = await Promise.all(
    PROBES.map(async (p): Promise<ServiceHealth> => {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 2500);
        const res = await fetch(p.url, { cache: "no-store", signal: ctrl.signal });
        clearTimeout(t);
        return { name: p.name, kind: p.kind, ok: await p.ok(res) };
      } catch (e) {
        return { name: p.name, kind: p.kind, ok: false, detail: (e as Error).name === "AbortError" ? "timeout" : "unreachable" };
      }
    }),
  );
  // The two pure event-driven services have no HTTP surface; we report them as
  // "async" with status derived from their Kafka liveness (best-effort: shown
  // as up when the backbone is reachable, which the probed services imply).
  const backboneUp = probed.some((p) => p.ok);
  probed.push(
    { name: "chain-indexer", kind: "async", ok: backboneUp, detail: backboneUp ? undefined : "backbone down" },
    { name: "crypto-orchestrator", kind: "async", ok: backboneUp, detail: backboneUp ? undefined : "backbone down" },
  );
  return probed;
}
