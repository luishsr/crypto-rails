"use client";

import { useState } from "react";
import { Card, Money, PageTitle, SectionTitle, Empty, Pill } from "@/components/ui";
import { Button, AmountInput, Toast } from "@/components/controls";
import { usePoll } from "@/lib/usePoll";
import clsx from "clsx";
import { PiggyBank, TrendingUp, Sparkles } from "lucide-react";

type Product = { key: string; name: string; category: string; apyBps: number; blurb: string; risk: string };
type PositionView = { id: string; product: string; name: string; principalUnits: string; apyBps: number; status: string; yieldUnits: string; valueUnits: string };
type Invest = { products: Product[]; positions: PositionView[] };

const ICON: Record<string, React.ElementType> = { savings: PiggyBank, staking: Sparkles, fund: TrendingUp };
const RISK: Record<string, { tone: "pos" | "warn" | "gold"; label: string }> = {
  none: { tone: "pos", label: "No risk" }, low: { tone: "gold", label: "Low risk" }, medium: { tone: "warn", label: "Medium risk" },
};

export default function Invest() {
  // Poll fast so positions visibly accrue (demo time is accelerated).
  const { data, refresh } = usePoll<Invest>("/api/invest", 1500);
  const [selected, setSelected] = useState<string>("savings");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ k: "ok" | "err"; t: string } | null>(null);

  const open = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await fetch("/api/invest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ product: selected, amount }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "failed");
      setMsg({ k: "ok", t: `Invested ${amount} ETH. It starts earning immediately.` });
      setAmount(""); refresh();
    } catch (e) { setMsg({ k: "err", t: (e as Error).message }); } finally { setBusy(false); }
  };

  const open_positions = (data?.positions ?? []).filter((p) => p.status === "open");
  const sel = data?.products.find((p) => p.key === selected);

  return (
    <div className="space-y-6">
      <PageTitle title="Savings & Investments" sub="Put your money to work. Yield accrues continuously — watch it grow." />

      <div className="grid gap-4 md:grid-cols-3">
        {(data?.products ?? []).map((p) => {
          const Icon = ICON[p.category] ?? PiggyBank;
          const risk = RISK[p.risk] ?? RISK.low;
          const active = selected === p.key;
          return (
            <button key={p.key} onClick={() => setSelected(p.key)}
              className={clsx("card p-5 text-left transition", active ? "border-brand shadow-brand ring-2 ring-brand/20" : "hover:border-brand/40")}>
              <div className="flex items-center justify-between">
                <div className="grid h-10 w-10 place-items-center rounded-xl bg-brand-soft text-brand"><Icon size={20} /></div>
                <Pill tone={risk.tone}>{risk.label}</Pill>
              </div>
              <div className="mt-3 text-sm font-semibold">{p.name}</div>
              <div className="mt-0.5 text-2xl font-bold text-brand">{(p.apyBps / 100).toFixed(2)}<span className="text-sm font-medium">% APY</span></div>
              <p className="mt-1 text-xs text-faint">{p.blurb}</p>
            </button>
          );
        })}
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card className="p-6">
          <SectionTitle>Invest in {sel?.name ?? "…"}</SectionTitle>
          <AmountInput value={amount} onChange={setAmount} />
          {msg && <div className="mt-3"><Toast kind={msg.k}>{msg.t}</Toast></div>}
          <Button onClick={open} loading={busy} className="mt-4 w-full" disabled={!amount}>Invest {amount || "0"} ETH</Button>
          <p className="mt-2 text-center text-xs text-faint">Earning {sel ? (sel.apyBps / 100).toFixed(2) : "—"}% APY · withdraw anytime</p>
        </Card>

        <Card className="p-6">
          <SectionTitle>Your positions</SectionTitle>
          {open_positions.length === 0 ? (
            <Empty>No investments yet. Pick a product and start earning.</Empty>
          ) : (
            <div className="space-y-3">
              {open_positions.map((p) => <PositionCard key={p.id} pos={p} onRedeem={refresh} />)}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

function PositionCard({ pos, onRedeem }: { pos: PositionView; onRedeem: () => void }) {
  const [busy, setBusy] = useState(false);
  const redeem = async () => {
    setBusy(true);
    try {
      await fetch(`/api/invest/${pos.id}/redeem`, { method: "POST" });
      onRedeem();
    } finally { setBusy(false); }
  };
  return (
    <div className="rounded-xl border border-line p-4">
      <div className="flex items-center justify-between">
        <div>
          <div className="text-sm font-semibold">{pos.name}</div>
          <Pill tone="brand" className="mt-1">{(pos.apyBps / 100).toFixed(2)}% APY</Pill>
        </div>
        <div className="text-right">
          <div className="text-lg font-semibold tabular-nums"><Money units={pos.valueUnits} frac={6} /></div>
          <div className="text-xs text-pos">+<Money units={pos.yieldUnits} frac={8} /> earned</div>
        </div>
      </div>
      <Button variant="ghost" onClick={redeem} loading={busy} className="mt-3 w-full">Redeem to wallet</Button>
    </div>
  );
}
