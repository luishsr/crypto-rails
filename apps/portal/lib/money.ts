export interface Money { asset: string; units: string; scale: number }

export function formatUnits(units: string, scale: number, maxFrac = 4): string {
  const neg = units.startsWith("-");
  const digits = (neg ? units.slice(1) : units).padStart(scale + 1, "0");
  const whole = (digits.slice(0, digits.length - scale) || "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  let frac = scale > 0 ? digits.slice(digits.length - scale) : "";
  frac = frac.slice(0, maxFrac).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}

/** Big-int safe wei -> ETH for display. */
export function eth(units: string | bigint | undefined, maxFrac = 4): string {
  if (units === undefined) return "0";
  return formatUnits(units.toString(), 18, maxFrac);
}

export function toUnits(amount: string, scale = 18): string {
  const clean = amount.trim().replace(/,/g, "");
  const [whole, frac = ""] = clean.split(".");
  const fracPadded = (frac + "0".repeat(scale)).slice(0, scale);
  const combined = `${whole || "0"}${fracPadded}`.replace(/^0+(?=\d)/, "");
  return combined === "" ? "0" : combined;
}

export function shortHex(s: string, lead = 6, tail = 4): string {
  if (!s || s.length <= lead + tail + 1) return s;
  return `${s.slice(0, lead)}…${s.slice(-tail)}`;
}
