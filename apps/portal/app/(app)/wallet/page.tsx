"use client";

import { useState } from "react";
import { Card, Money, PageTitle, SectionTitle, Empty, Pill } from "@/components/ui";
import { Button, AmountInput, Toast } from "@/components/controls";
import { ActivityRow } from "@/components/activity-row";
import { usePoll } from "@/lib/usePoll";
import { shortHex } from "@/lib/money";
import { Copy, Check, Plus, QrCode } from "lucide-react";
import type { Activity } from "@/lib/store";

type Summary = { customer: { address: string }; balance: { available: { units: string }; pendingIncoming: { units: string } } };

export default function WalletPage() {
  const { data, refresh } = usePoll<Summary>("/api/summary", 2500);
  const { data: act, refresh: refreshAct } = usePoll<{ activity: Activity[] }>("/api/activity", 3000);
  const [amount, setAmount] = useState("1");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ k: "ok" | "err"; t: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const addr = data?.customer.address ?? "";
  const copy = () => { navigator.clipboard.writeText(addr); setCopied(true); setTimeout(() => setCopied(false), 1200); };

  const deposit = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await fetch("/api/deposit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ amount }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "failed");
      setMsg({ k: "ok", t: `Deposit of ${amount} ETH sent — it will land in a few seconds.` });
      refresh(); refreshAct();
    } catch (e) { setMsg({ k: "err", t: (e as Error).message }); } finally { setBusy(false); }
  };

  const walletActivity = (act?.activity ?? []).filter((a) => a.kind === "deposit" || a.kind === "withdraw");

  return (
    <div className="space-y-6">
      <PageTitle title="Wallet" sub="Your spendable balance and on-chain deposit address." />

      <div className="grid gap-5 lg:grid-cols-2">
        <Card className="p-6">
          <div className="label">Available balance</div>
          <div className="mt-1 text-3xl font-semibold"><Money units={data?.balance.available.units} frac={6} /></div>
          {data && BigInt(data.balance.pendingIncoming.units) > 0n && (
            <Pill tone="pos" className="mt-3">+ <Money units={data.balance.pendingIncoming.units} /> arriving</Pill>
          )}

          <div className="mt-6 rounded-xl border border-line bg-canvas p-4">
            <div className="flex items-center gap-2 text-xs text-faint"><QrCode size={14} /> Your deposit address</div>
            <div className="mt-2 flex items-center justify-between gap-2">
              <code className="truncate text-sm">{addr ? shortHex(addr, 14, 8) : "…"}</code>
              <button onClick={copy} className="shrink-0 rounded-lg border border-line bg-card p-2 text-sub hover:text-brand">
                {copied ? <Check size={15} className="text-pos" /> : <Copy size={15} />}
              </button>
            </div>
            <p className="mt-2 text-xs text-faint">Send ETH here from any wallet — it credits automatically once confirmed.</p>
          </div>
        </Card>

        <Card className="p-6">
          <SectionTitle>Add money (demo)</SectionTitle>
          <p className="mb-4 text-sm text-sub">Simulate receiving an on-chain deposit to your address.</p>
          <AmountInput value={amount} onChange={setAmount} />
          <div className="mt-3 flex gap-2">
            {["0.5", "1", "5"].map((v) => (
              <button key={v} onClick={() => setAmount(v)} className="rounded-full border border-line px-3 py-1 text-xs text-sub hover:border-brand hover:text-brand">{v} ETH</button>
            ))}
          </div>
          <Button onClick={deposit} loading={busy} className="mt-5 w-full"><Plus size={16} /> Receive {amount || "0"} ETH</Button>
          {msg && <div className="mt-3"><Toast kind={msg.k}>{msg.t}</Toast></div>}
        </Card>
      </div>

      <Card className="p-5">
        <SectionTitle>Deposits &amp; withdrawals</SectionTitle>
        {walletActivity.length === 0 ? <Empty>No wallet activity yet.</Empty> : (
          <div className="divide-y divide-line">{walletActivity.map((a) => <ActivityRow key={a.id} a={a} />)}</div>
        )}
      </Card>
    </div>
  );
}
