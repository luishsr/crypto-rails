import type { Money } from "./types";

/** Format integer minor units as a human decimal string (trimmed). Pure — no deps. */
export function formatUnits(units: string, scale: number, maxFrac = 6): string {
  const neg = units.startsWith("-");
  const digits = (neg ? units.slice(1) : units).padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale) || "0";
  let frac = scale > 0 ? digits.slice(digits.length - scale) : "";
  frac = frac.slice(0, maxFrac).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}

export function formatMoney(m: Money | undefined, maxFrac = 6): string {
  if (!m) return "—";
  return `${formatUnits(m.units, m.scale, maxFrac)} ${m.asset}`;
}

/** Parse a decimal string (e.g. "0.4") to integer minor units at the given scale. */
export function toUnits(amount: string, scale: number): string {
  const [whole, frac = ""] = amount.trim().split(".");
  const fracPadded = (frac + "0".repeat(scale)).slice(0, scale);
  const combined = `${whole}${fracPadded}`.replace(/^0+(?=\d)/, "");
  return combined === "" ? "0" : combined;
}

export function shortHex(s: string, lead = 6, tail = 4): string {
  if (!s || s.length <= lead + tail + 2) return s;
  return `${s.slice(0, lead)}…${s.slice(-tail)}`;
}

export function isZero(m: Money | undefined): boolean {
  return !m || /^-?0+$/.test(m.units);
}
