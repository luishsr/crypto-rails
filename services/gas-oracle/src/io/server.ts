import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { z } from "zod";
import { selectCoins, type CoinSelectParams, type Utxo } from "../core/coinSelect.js";
import type { FeeOracle } from "./feeOracle.js";
import type { Logger } from "./logger.js";

/**
 * The gas-oracle HTTP surface (overview.md: gas-oracle on :8082):
 *   POST /evm/estimate  — EIP-1559 fast/normal/slow fee tiers (+ a fee quote).
 *   POST /utxo/select   — branch-and-bound + knapsack coin selection.
 *   GET  /health        — liveness.
 *
 * All bigints cross the wire as decimal STRINGS (wei/sats overflow float64), and
 * every request body is validated with zod before it reaches the pure core.
 */

const bigintString = z.string().regex(/^\d+$/, "expected a non-negative integer string");

const EvmEstimateBody = z.object({
  chain: z.string(),
  /** If provided (with asset+scale), the response includes a concrete fee quote. */
  gasLimit: z.number().int().positive().optional(),
  asset: z.string().optional(),
  scale: z.number().int().nonnegative().optional(),
});

const UtxoSelectBody = z.object({
  chain: z.string().optional(),
  utxos: z.array(z.object({ txid: z.string(), vout: z.number().int().nonnegative(), value: bigintString })),
  targetValue: bigintString,
  feeRate: bigintString.optional(), // if omitted, pulled from node-gateway for `chain`
  sizes: z
    .object({
      inputVBytes: z.number().int().positive(),
      outputVBytes: z.number().int().positive(),
      overheadVBytes: z.number().int().nonnegative(),
    })
    .optional(),
  dustThreshold: bigintString.optional(),
  numRecipientOutputs: z.number().int().positive().optional(),
  asset: z.string().optional(),
  scale: z.number().int().nonnegative().optional(),
});

export interface UtxoDefaults {
  sizes: { inputVBytes: number; outputVBytes: number; overheadVBytes: number };
  dustThreshold: bigint;
}

export const DEFAULT_UTXO_DEFAULTS: UtxoDefaults = {
  // P2WPKH (native SegWit) vByte sizes; overhead includes the segwit marker/flag.
  sizes: { inputVBytes: 68, outputVBytes: 31, overheadVBytes: 11 },
  dustThreshold: 546n,
};

export function createGasOracleServer(
  feeOracle: FeeOracle,
  log: Logger,
  utxoDefaults: UtxoDefaults = DEFAULT_UTXO_DEFAULTS,
): Server {
  return createServer((req, res) => {
    void handle(req, res, feeOracle, log, utxoDefaults).catch((err) => {
      log.error("unhandled request error", { err: String(err) });
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
    });
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  feeOracle: FeeOracle,
  log: Logger,
  utxoDefaults: UtxoDefaults,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { status: "ok" });
  }

  if (req.method === "POST" && url.pathname === "/evm/estimate") {
    const parsed = EvmEstimateBody.safeParse(await readJson(req));
    if (!parsed.success) return sendJson(res, 400, { error: parsed.error.format() });
    const { chain, gasLimit, asset, scale } = parsed.data;

    const est = await feeOracle.estimateEvm(chain);
    // The "normal" tier is the fence the orchestrator reserves against.
    const fee =
      gasLimit !== undefined && asset !== undefined && scale !== undefined
        ? {
            asset,
            units: (BigInt(est.normal.maxFeePerGas) * BigInt(gasLimit)).toString(),
            scale,
          }
        : undefined;

    return sendJson(res, 200, {
      chain,
      baseFeePerGas: est.baseFeePerGas,
      slow: est.slow,
      normal: est.normal,
      fast: est.fast,
      ...(fee ? { fee } : {}),
      detail: {
        maxFeePerGas: est.normal.maxFeePerGas,
        maxPriorityFeePerGas: est.normal.maxPriorityFeePerGas,
        baseFeePerGas: est.baseFeePerGas,
        ...(gasLimit !== undefined ? { gasLimit: String(gasLimit) } : {}),
      },
    });
  }

  if (req.method === "POST" && url.pathname === "/utxo/select") {
    const parsed = UtxoSelectBody.safeParse(await readJson(req));
    if (!parsed.success) return sendJson(res, 400, { error: parsed.error.format() });
    const body = parsed.data;

    let feeRate: bigint;
    if (body.feeRate !== undefined) feeRate = BigInt(body.feeRate);
    else if (body.chain !== undefined) feeRate = await feeOracle.utxoFeeRate(body.chain);
    else return sendJson(res, 400, { error: "feeRate or chain is required" });

    const params: CoinSelectParams = {
      utxos: body.utxos.map((u): Utxo => ({ txid: u.txid, vout: u.vout, value: BigInt(u.value) })),
      targetValue: BigInt(body.targetValue),
      feeRate,
      sizes: body.sizes ?? utxoDefaults.sizes,
      dustThreshold: body.dustThreshold !== undefined ? BigInt(body.dustThreshold) : utxoDefaults.dustThreshold,
      ...(body.numRecipientOutputs !== undefined ? { numRecipientOutputs: body.numRecipientOutputs } : {}),
    };

    const result = selectCoins(params);
    if (!result.ok) {
      // 422: a valid request we simply cannot satisfy with these coins.
      return sendJson(res, 422, { ok: false, reason: result.reason });
    }

    const sel = result.selection;
    const feeSats = sel.fee.toString();
    return sendJson(res, 200, {
      ok: true,
      strategy: sel.strategy,
      inputs: sel.inputs.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value.toString() })),
      feeSats,
      change: sel.change.toString(),
      hasChange: sel.hasChange,
      outputsCount: sel.outputsCount,
      // Money form so the orchestrator can fence it against the user's max fee.
      ...(body.asset !== undefined && body.scale !== undefined
        ? { fee: { asset: body.asset, units: feeSats, scale: body.scale } }
        : {}),
    });
  }

  sendJson(res, 404, { error: "not found" });
  log.warn("no route", { method: req.method, path: url.pathname });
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
