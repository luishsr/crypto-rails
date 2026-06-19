import clsx from "clsx";
import { type ReactNode } from "react";
import { eth } from "@/lib/money";

export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={clsx("card", className)}>{children}</div>;
}

export function Money({ units, sign, className, frac = 4 }: { units: string | undefined; sign?: boolean; className?: string; frac?: number }) {
  const u = units ?? "0";
  const negative = u.startsWith("-");
  const tone = sign ? (negative ? "text-neg" : BigInt(u) === 0n ? "text-ink" : "text-pos") : "";
  const prefix = sign && !negative && BigInt(u) > 0n ? "+" : "";
  return <span className={clsx("tabular-nums", tone, className)}>{prefix}{eth(u, frac)} <span className="text-[0.8em] font-normal text-faint">ETH</span></span>;
}

type Tone = "brand" | "pos" | "neg" | "warn" | "gold" | "neutral";
const PILL: Record<Tone, string> = {
  brand: "bg-brand-soft text-brand",
  pos: "bg-pos/10 text-pos",
  neg: "bg-neg/10 text-neg",
  warn: "bg-warn/10 text-warn",
  gold: "bg-gold/10 text-gold",
  neutral: "bg-canvas text-sub",
};
export function Pill({ tone = "neutral", children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return <span className={clsx("pill", PILL[tone], className)}>{children}</span>;
}

export function SectionTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-3 flex items-center justify-between">
      <h2 className="text-sm font-semibold text-ink">{children}</h2>
      {action}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="py-8 text-center text-sm text-faint">{children}</div>;
}

export function PageTitle({ title, sub }: { title: string; sub?: string }) {
  return (
    <div className="mb-6">
      <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
      {sub && <p className="mt-1 text-sm text-sub">{sub}</p>}
    </div>
  );
}
