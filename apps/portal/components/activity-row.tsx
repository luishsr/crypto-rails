import { ArrowDownLeft, ArrowUpRight, Landmark, TrendingUp, Send, PiggyBank, Sparkles } from "lucide-react";
import { Money } from "./ui";
import type { Activity } from "@/lib/store";

const ICON: Record<Activity["kind"], { icon: React.ElementType; tone: string }> = {
  deposit: { icon: ArrowDownLeft, tone: "bg-pos/10 text-pos" },
  pay_in: { icon: ArrowDownLeft, tone: "bg-pos/10 text-pos" },
  redeem: { icon: PiggyBank, tone: "bg-pos/10 text-pos" },
  loan_out: { icon: Landmark, tone: "bg-brand-soft text-brand" },
  withdraw: { icon: ArrowUpRight, tone: "bg-neg/10 text-neg" },
  pay_out: { icon: Send, tone: "bg-neg/10 text-neg" },
  loan_repay: { icon: Landmark, tone: "bg-neg/10 text-neg" },
  save: { icon: TrendingUp, tone: "bg-brand-soft text-brand" },
  interest: { icon: Sparkles, tone: "bg-gold/10 text-gold" },
};

function when(iso: string): string {
  const d = Date.now() - new Date(iso).getTime();
  if (d < 60_000) return "just now";
  if (d < 3_600_000) return `${Math.floor(d / 60_000)}m ago`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)}h ago`;
  return new Date(iso).toLocaleDateString();
}

export function ActivityRow({ a }: { a: Activity }) {
  const { icon: Icon, tone } = ICON[a.kind] ?? ICON.deposit;
  return (
    <div className="flex items-center gap-3 py-3">
      <div className={`grid h-9 w-9 shrink-0 place-items-center rounded-full ${tone}`}><Icon size={16} /></div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{a.title}</div>
        {a.detail && <div className="truncate text-xs text-faint">{a.detail}</div>}
      </div>
      <div className="text-right">
        <Money units={a.amountUnits} sign className="text-sm font-semibold" frac={4} />
        <div className="text-[11px] text-faint">{when(a.ts)}</div>
      </div>
    </div>
  );
}
