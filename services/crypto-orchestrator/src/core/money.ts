import type { Money } from "@crypto-rails/events";

/**
 * Money arithmetic that NEVER touches floating point (overview.md convention #1):
 * a value is `{ asset, units, scale }` where `units` is a *signed integer string*
 * of minor units (wei, satoshi, cents). 1e18 wei overflows float64, so all maths
 * is done with `bigint` and serialised straight back to a base-10 string.
 *
 * The functions are pure and total over same-(asset,scale) operands; mixing
 * assets or scales is a programming error and throws, because silently coercing
 * value across units is exactly the class of bug a ledger exists to prevent.
 */
export type { Money };

function assertSameUnit(a: Money, b: Money): void {
  if (a.asset !== b.asset || a.scale !== b.scale) {
    throw new Error(
      `money unit mismatch: ${a.asset}(scale ${a.scale}) vs ${b.asset}(scale ${b.scale})`,
    );
  }
}

/** Normalise a bigint back into the Money string form (no "-0", no leading +). */
function withUnits(template: Money, value: bigint): Money {
  return { asset: template.asset, units: value.toString(10), scale: template.scale };
}

export function zero(asset: string, scale: number): Money {
  return { asset, units: "0", scale };
}

/** Flip the sign — used to turn a credit into the debit leg of a posting. */
export function negate(m: Money): Money {
  return withUnits(m, -BigInt(m.units));
}

export function add(a: Money, b: Money): Money {
  assertSameUnit(a, b);
  return withUnits(a, BigInt(a.units) + BigInt(b.units));
}

export function subtract(a: Money, b: Money): Money {
  assertSameUnit(a, b);
  return withUnits(a, BigInt(a.units) - BigInt(b.units));
}

/** -1 if a<b, 0 if equal, 1 if a>b. Throws on unit mismatch. */
export function compare(a: Money, b: Money): -1 | 0 | 1 {
  assertSameUnit(a, b);
  const x = BigInt(a.units);
  const y = BigInt(b.units);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function isGreaterThan(a: Money, b: Money): boolean {
  return compare(a, b) > 0;
}

export function isNegative(m: Money): boolean {
  return BigInt(m.units) < 0n;
}
