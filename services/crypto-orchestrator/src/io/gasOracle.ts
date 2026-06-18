import type { Money } from "../core/money.js";
import type { ChainFamily } from "../grpc/signing.js";

/**
 * The orchestrator's view of the gas-oracle (overview.md: gas-oracle on :8082).
 * It asks "what network fee should I expect for this transfer?" and gets back a
 * concrete `Money`. The saga reserves `maxNetworkFee` up front (user-authorised);
 * this quote is the REAL expected cost, and if it exceeds what was reserved the
 * saga treats it as a gas-spike rejection rather than silently overpaying.
 */
export interface FeeQuoteRequest {
  chain: string;
  family: ChainFamily;
  asset: string;
  scale: number;
  amount: Money;
  toAddress: string;
  /**
   * EVM gas units for this transfer (21000 native, more for tokens). The oracle
   * returns `fee = maxFeePerGas × gasLimit`; ignored for UTXO, where the fee falls
   * out of coin selection.
   */
  gasLimit: number;
}

export interface FeeQuote {
  /** Expected network fee, in the same asset/scale the fee is paid in. */
  fee: Money;
  /** Opaque detail for audit/telemetry (e.g. maxFeePerGas, gasLimit, sat/vByte). */
  detail: Record<string, string>;
}

export interface GasOracleClient {
  estimateNetworkFee(req: FeeQuoteRequest): Promise<FeeQuote>;
}

/**
 * HTTP implementation against the gas-oracle service. Kept tiny and dependency-
 * free (global fetch). Injected into the saga; tests use a fake instead.
 */
export class HttpGasOracleClient implements GasOracleClient {
  constructor(private readonly baseUrl: string) {}

  async estimateNetworkFee(req: FeeQuoteRequest): Promise<FeeQuote> {
    const path = req.family === "evm" ? "/evm/estimate" : "/utxo/select";
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw new Error(`gas-oracle ${path} -> HTTP ${res.status}`);
    return (await res.json()) as FeeQuote;
  }
}
