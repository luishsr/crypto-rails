"use client";

import { useState } from "react";
import { Card, Money, PageTitle } from "@/components/ui";
import { Button, Input, Field, AmountInput, Toast } from "@/components/controls";
import { usePoll } from "@/lib/usePoll";
import clsx from "clsx";
import { Users, Globe, Zap } from "lucide-react";

type Summary = { balance: { available: { units: string } } };
type Customers = { customers: { userId: string; displayName: string }[] };

export default function Pay() {
  const { data: sum, refresh } = usePoll<Summary>("/api/summary", 3000);
  const { data: cust } = usePoll<Customers>("/api/customers", 5000);
  const [mode, setMode] = useState<"member" | "address">("member");
  const [toUser, setToUser] = useState("");
  const [toAddr, setToAddr] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ k: "ok" | "err"; t: string } | null>(null);

  const submit = async () => {
    setBusy(true); setMsg(null);
    try {
      const isMember = mode === "member";
      const url = isMember ? "/api/pay" : "/api/withdraw";
      const body = isMember ? { toUser, amount, note } : { amount, toAddress: toAddr };
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "failed");
      setMsg({ k: "ok", t: isMember ? `Sent ${amount} ETH instantly.` : `Withdrawal of ${amount} ETH submitted — settling on-chain.` });
      setAmount(""); setNote("");
      refresh();
    } catch (e) { setMsg({ k: "err", t: (e as Error).message }); } finally { setBusy(false); }
  };

  return (
    <div className="mx-auto max-w-xl space-y-6">
      <PageTitle title="Send money" sub="Pay another member instantly and for free, or withdraw to any crypto address." />

      <div className="grid grid-cols-2 gap-2 rounded-2xl border border-line bg-card p-1">
        <Tab active={mode === "member"} onClick={() => setMode("member")} icon={<Users size={16} />}>To a member</Tab>
        <Tab active={mode === "address"} onClick={() => setMode("address")} icon={<Globe size={16} />}>To an address</Tab>
      </div>

      <Card className="space-y-5 p-6">
        <div className="flex items-center justify-between rounded-xl bg-canvas px-4 py-3 text-sm">
          <span className="text-sub">Available</span>
          <Money units={sum?.balance.available.units} className="font-semibold" />
        </div>

        {mode === "member" ? (
          <Field label="Recipient" hint={cust && cust.customers.length === 0 ? "No other members yet — open the portal in another tab and sign in as someone else." : undefined}>
            <select className="input" value={toUser} onChange={(e) => setToUser(e.target.value)}>
              <option value="">Select a member…</option>
              {(cust?.customers ?? []).map((c) => <option key={c.userId} value={c.userId}>{c.displayName} (@{c.userId})</option>)}
            </select>
          </Field>
        ) : (
          <Field label="Destination address">
            <Input placeholder="0x70997970C51812dc3A010C7d01b50e0d17dc79C8" value={toAddr} onChange={(e) => setToAddr(e.target.value)} className="font-mono text-sm" />
          </Field>
        )}

        <Field label="Amount"><AmountInput value={amount} onChange={setAmount} /></Field>

        {mode === "member" && (
          <Field label="Note (optional)"><Input placeholder="What's it for?" value={note} onChange={(e) => setNote(e.target.value)} /></Field>
        )}

        {mode === "member"
          ? <div className="flex items-center gap-2 text-xs text-pos"><Zap size={14} /> Instant &amp; free — a single ledger transfer between members.</div>
          : <div className="text-xs text-faint">Goes through the withdrawal saga: reserve → sign → broadcast → settle on-chain.</div>}

        {msg && <Toast kind={msg.k}>{msg.t}</Toast>}
        <Button onClick={submit} loading={busy} className="w-full" disabled={!amount || (mode === "member" ? !toUser : !toAddr)}>
          {mode === "member" ? "Send payment" : "Withdraw"}
        </Button>
      </Card>
    </div>
  );
}

function Tab({ active, onClick, icon, children }: { active: boolean; onClick: () => void; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <button onClick={onClick} className={clsx("flex items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-medium transition", active ? "bg-brand text-white shadow-brand" : "text-sub hover:bg-canvas")}>
      {icon} {children}
    </button>
  );
}
