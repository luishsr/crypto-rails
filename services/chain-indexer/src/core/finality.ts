import type { ChainFamily } from "./types.js";

/**
 * Per-chain finality configuration. Finality is NOT a constant (overview.md
 * convention #6): each chain has a different probabilistic-finality curve, so
 * the number of confirmations we wait before crediting funds as *spendable* is
 * tuned per chain to the depth at which a reorg becomes economically/practically
 * impossible for an attacker to produce.
 */
export interface ChainConfig {
  readonly chain: string;
  readonly family: ChainFamily;
  /**
   * Confirmations required before a deposit is "confirmed" (spendable). A
   * deposit is *detected* at 1 confirmation (user sees pending funds) but only
   * *confirmed* — and thus credited to available balance — at this depth.
   */
  readonly requiredConfirmations: number;
  /**
   * How far behind the tip we keep the cursor while still emitting `detected`.
   * We index right up to the tip so users see pending funds fast; reorgs are
   * handled explicitly rather than avoided by lagging, so this is small.
   */
  readonly tipLag: number;
  /**
   * Ring-buffer depth of recent block hashes retained for reorg detection. MUST
   * exceed requiredConfirmations: a reorg deeper than the buffer cannot be
   * resolved to a common ancestor, and a reorg deeper than `requiredConfirmations`
   * is the catastrophic case we accept we cannot auto-heal (funds already
   * credited). The margin gives headroom for monitoring/alerting.
   */
  readonly historyDepth: number;
  /** Native asset symbol (gas/coin) of the chain. */
  readonly nativeAsset: string;
  /** Native asset scale (decimals): ETH/BSC/MATIC = 18, BTC/LTC = 8. */
  readonly nativeScale: number;
}

/**
 * The finality table. The numbers below are deliberate, not folklore:
 *
 *  - ethereum (12): pre-Merge convention that survived because it maps to ~144s
 *    (12 × 12s). With Gasper finality a block is economically final after two
 *    epochs (~13 min), but 12 confs is the long-standing exchange default that
 *    makes a same-slot reorg or a short re-org vanishingly unlikely for normal
 *    deposit sizes.
 *  - bsc (15): 3s blocks, 21 validators, fast but historically prone to short
 *    reorgs; ~45s of confirmations is the common custodial setting.
 *  - polygon (128): the killer detail. Polygon PoS has produced reorgs over 100
 *    blocks deep. Heimdall checkpoints (~256 blocks) are the real finality
 *    boundary; 128 is the widely-adopted "safe" depth that sits inside a
 *    checkpoint window without waiting the full ~30+ minutes.
 *  - bitcoin (3): the classic "6 confirmations" is for high-value settlement;
 *    for custodial deposit crediting 3 (~30 min) is a common risk-adjusted
 *    threshold. PoW reorgs beyond a couple of blocks require enormous hashpower.
 *  - litecoin (6): 2.5-min blocks; 6 confs ≈ 15 min, comparable PoW-security
 *    risk profile to Bitcoin at 3.
 *
 * historyDepth is sized to comfortably exceed the deepest plausible reorg
 * (Polygon dominates at 128 → 256 buffer) so the common-ancestor walk never
 * runs off the end of the buffer in normal operation.
 */
export const CHAIN_CONFIGS: Record<string, ChainConfig> = {
  ethereum: { chain: "ethereum", family: "evm", requiredConfirmations: 12, tipLag: 0, historyDepth: 64, nativeAsset: "ETH", nativeScale: 18 },
  bsc: { chain: "bsc", family: "evm", requiredConfirmations: 15, tipLag: 0, historyDepth: 64, nativeAsset: "BNB", nativeScale: 18 },
  polygon: { chain: "polygon", family: "evm", requiredConfirmations: 128, tipLag: 0, historyDepth: 256, nativeAsset: "MATIC", nativeScale: 18 },
  bitcoin: { chain: "bitcoin", family: "utxo", requiredConfirmations: 3, tipLag: 0, historyDepth: 32, nativeAsset: "BTC", nativeScale: 8 },
  litecoin: { chain: "litecoin", family: "utxo", requiredConfirmations: 6, tipLag: 0, historyDepth: 32, nativeAsset: "LTC", nativeScale: 8 },
};

export function chainConfig(chain: string): ChainConfig {
  const cfg = CHAIN_CONFIGS[chain];
  if (!cfg) throw new Error(`no finality config for chain "${chain}"`);
  // Local devnet override: FINALITY_<CHAIN> lets the demo confirm in seconds on
  // anvil instead of waiting the production depth (ethereum=12). Production never
  // sets these — the table above is the real, deliberate policy.
  const override = process.env[`FINALITY_${chain.toUpperCase()}`];
  if (override && Number.isInteger(Number(override)) && Number(override) > 0) {
    return { ...cfg, requiredConfirmations: Number(override) };
  }
  return cfg;
}
