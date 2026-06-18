/**
 * UTXO coin selection — the "UTXO management" deliverable.
 *
 * Selecting which coins to spend is a real optimisation problem. We use the same
 * two-stage strategy as Bitcoin Core:
 *
 *   1. BRANCH-AND-BOUND (BnB) searches for a CHANGELESS solution — a subset of
 *      coins whose value covers the target + fee so exactly that the leftover is
 *      smaller than the cost of creating (and later spending) a change output. A
 *      changeless transaction is cheaper now AND avoids bloating the UTXO set, so
 *      it is strictly preferable when one exists.
 *   2. KNAPSACK FALLBACK: when no tight changeless subset exists, fall back to a
 *      greedy accumulation that DOES create a change output — unless the change
 *      would be dust, in which case the change is dropped and donated to the fee.
 *
 * FEE MODEL: fee = (nInputs·inSize + nOutputs·outSize + overhead) · feeRate, in
 * sat/vByte. Because the fee depends on the number of inputs, BnB works in
 * "effective value" space: effectiveValue(utxo) = value − feeRate·inSize, i.e. the
 * value a coin contributes AFTER paying for its own input. A coin whose effective
 * value is ≤ 0 is uneconomical to spend and is dropped.
 *
 * All values are satoshis as bigint.
 */

export interface Utxo {
  txid: string;
  vout: number;
  value: bigint; // satoshis
}

export interface TxSizes {
  /** vBytes per input (e.g. P2WPKH ≈ 68). */
  inputVBytes: number;
  /** vBytes per output (e.g. P2WPKH ≈ 31). */
  outputVBytes: number;
  /** Fixed per-tx overhead in vBytes (version, locktime, segwit marker ≈ 10–11). */
  overheadVBytes: number;
}

export interface CoinSelectParams {
  utxos: Utxo[];
  /** Amount to send to the recipient(s), satoshis. */
  targetValue: bigint;
  /** Fee rate in sat/vByte. */
  feeRate: bigint;
  sizes: TxSizes;
  /** Outputs below this are dust and are never created. */
  dustThreshold: bigint;
  /** Number of recipient outputs (default 1). */
  numRecipientOutputs?: number;
}

export interface Selection {
  inputs: Utxo[];
  fee: bigint;
  change: bigint; // 0 when changeless
  hasChange: boolean;
  outputsCount: number; // recipients + (change ? 1 : 0)
  /** "bnb" (changeless) or "knapsack" (with/without dust change), for telemetry. */
  strategy: "bnb" | "knapsack";
}

export type CoinSelectResult =
  | { ok: true; selection: Selection }
  | { ok: false; reason: "insufficient_funds" };

interface EffUtxo {
  utxo: Utxo;
  eff: bigint;
}

/**
 * Branch-and-bound search for a changeless subset whose effective-value sum lands
 * in [targetEff, targetEff + costOfChange]. Returns the least-waste subset, or null.
 */
function branchAndBound(pool: EffUtxo[], targetEff: bigint, costOfChange: bigint): Utxo[] | null {
  const n = pool.length;
  const total = pool.reduce((acc, u) => acc + u.eff, 0n);
  if (total < targetEff) return null; // can't even reach the target

  const upperBound = targetEff + costOfChange;

  // Suffix sums let us prune a branch that can't reach the target even by taking
  // every remaining coin.
  const remaining: bigint[] = new Array<bigint>(n + 1).fill(0n);
  for (let i = n - 1; i >= 0; i--) {
    remaining[i] = (remaining[i + 1] as bigint) + (pool[i] as EffUtxo).eff;
  }

  const selected: boolean[] = new Array<boolean>(n).fill(false);
  // Search state lives in an object: it is mutated inside the recursive closure,
  // and a plain `let` captured-and-assigned in a closure would defeat the compiler's
  // narrowing at the return. `bestWaste` starts one above the change cost so any
  // in-window solution beats the sentinel.
  const search = { best: null as number[] | null, bestWaste: costOfChange + 1n, tries: 0 };
  const MAX_TRIES = 100_000; // hard bound: BnB is exponential in the worst case

  const recurse = (depth: number, current: bigint): void => {
    if (search.tries++ > MAX_TRIES || (search.best !== null && search.bestWaste === 0n)) return;
    if (current > upperBound) return; // overshoot: leftover would exceed change cost
    if (current >= targetEff) {
      const waste = current - targetEff;
      if (waste < search.bestWaste) {
        search.bestWaste = waste;
        search.best = selected.flatMap((on, i) => (on ? [i] : []));
      }
      return; // any superset only grows `current`, never improving within window
    }
    if (depth === n) return;
    if (current + (remaining[depth] as bigint) < targetEff) return; // unreachable

    // Branch: include depth, then exclude depth.
    selected[depth] = true;
    recurse(depth + 1, current + (pool[depth] as EffUtxo).eff);
    selected[depth] = false;
    recurse(depth + 1, current);
  };

  recurse(0, 0n);
  return search.best === null ? null : search.best.map((i) => (pool[i] as EffUtxo).utxo);
}

export function selectCoins(params: CoinSelectParams): CoinSelectResult {
  const recipients = params.numRecipientOutputs ?? 1;
  const inSize = BigInt(params.sizes.inputVBytes);
  const outSize = BigInt(params.sizes.outputVBytes);
  const overhead = BigInt(params.sizes.overheadVBytes);
  const { feeRate, targetValue, dustThreshold } = params;

  const feeFor = (nIn: number, nOut: number): bigint =>
    feeRate * (BigInt(nIn) * inSize + BigInt(nOut) * outSize + overhead);

  // Effective value space; drop coins that cost more to spend than they're worth.
  const pool: EffUtxo[] = params.utxos
    .map((utxo) => ({ utxo, eff: utxo.value - feeRate * inSize }))
    .filter((e) => e.eff > 0n)
    .sort((a, b) => (a.eff < b.eff ? 1 : a.eff > b.eff ? -1 : 0)); // descending

  // The fee for everything except the inputs (overhead + recipient outputs). BnB's
  // effective values must cover the target PLUS this non-input fee.
  const notInputFee = feeRate * (overhead + BigInt(recipients) * outSize);
  const targetEff = targetValue + notInputFee;
  // Cost of a change output: create it now + spend it later (one future input).
  const costOfChange = feeRate * (outSize + inSize);

  // 1) Changeless via BnB.
  const changeless = branchAndBound(pool, targetEff, costOfChange);
  if (changeless) {
    const sum = changeless.reduce((acc, u) => acc + u.value, 0n);
    return {
      ok: true,
      selection: {
        inputs: changeless,
        fee: sum - targetValue, // all surplus (< costOfChange) is donated to the fee
        change: 0n,
        hasChange: false,
        outputsCount: recipients,
        strategy: "bnb",
      },
    };
  }

  // 2) Knapsack fallback: greedy by raw value, create change (dust-aware).
  const byValueDesc = [...params.utxos].sort((a, b) => (a.value < b.value ? 1 : a.value > b.value ? -1 : 0));
  const inputs: Utxo[] = [];
  let sum = 0n;
  for (const u of byValueDesc) {
    inputs.push(u);
    sum += u.value;
    const feeWithChange = feeFor(inputs.length, recipients + 1);
    if (sum >= targetValue + feeWithChange) {
      const change = sum - targetValue - feeWithChange;
      if (change >= dustThreshold) {
        return {
          ok: true,
          selection: {
            inputs: [...inputs],
            fee: feeWithChange,
            change,
            hasChange: true,
            outputsCount: recipients + 1,
            strategy: "knapsack",
          },
        };
      }
      // Change would be dust: drop the change output, donate the remainder to fee.
      return {
        ok: true,
        selection: {
          inputs: [...inputs],
          fee: sum - targetValue,
          change: 0n,
          hasChange: false,
          outputsCount: recipients,
          strategy: "knapsack",
        },
      };
    }
  }

  return { ok: false, reason: "insufficient_funds" };
}
