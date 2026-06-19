"use client";

import { useState } from "react";
import { Card, Money, PageTitle, SectionTitle, Empty, Pill } from "@/components/ui";
import { Button, AmountInput, Field, Toast } from "@/components/controls";
import { usePoll } from "@/lib/usePoll";
import { Landmark } from "lucide-react";

type LoanView = { id: string; principalUnits: string; aprBps: number; termMonths: number; status: string; accruedInterestUnits: string; outstandingUnits: string };
type Loans = { loans: LoanView[] };
type Summary = { balance: { available: { units: string } } };

const TERMS = [{ m: 6, apr: 7.9 }, { m: 12, apr: 9.9 }, { m: 24, apr: 11.9 }, { m: 36, apr: 13.9 }];

export default function LoansPage() {
  const { data, refresh } = usePoll<Loans>("/api/loans", 2500);
  const { refresh: refreshSum } = usePoll<Summary>("/api/summary", 4000);
  const [amount, setAmount] = useState("");
  const [term, setTerm] = useState(12);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ k: "ok" | "err"; t: string } | null>(null);

  const apply = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await fetch("/api/loans", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ amount, termMonths: term }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "failed");
      setMsg({ k: "ok", t: `${amount} ETH disbursed to your wallet.` });
      setAmount(""); refresh(); refreshSum();
    } catch (e) { setMsg({ k: "err", t: (e as Error).message }); } finally { setBusy(false); }
  };

  const active = (data?.loans ?? []).filter((l) => l.status === "active");
  const repaid = (data?.loans ?? []).filter((l) => l.status === "repaid");

  return (
    <div className="space-y-6">
      <PageTitle title="Loans" sub="Borrow against your account. Funds hit your wallet instantly; interest accrues until repaid." />

      <div className="grid gap-5 lg:grid-cols-2">
        <Card className="p-6">
          <SectionTitle>Apply for a loan</SectionTitle>
          <Field label="Amount"><AmountInput value={amount} onChange={setAmount} /></Field>
          <div className="mt-4">
            <div className="label mb-2">Term</div>
            <div className="grid grid-cols-4 gap-2">
              {TERMS.map((t) => (
                <button key={t.m} onClick={() => setTerm(t.m)}
                  className={`rounded-xl border p-2.5 text-center transition ${term === t.m ? "border-brand bg-brand-soft" : "border-line hover:border-brand/50"}`}>
                  <div className="text-sm font-semibold">{t.m}mo</div>
                  <div className="text-[11px] text-faint">{t.apr}% APR</div>
                </button>
              ))}
            </div>
          </div>
          {msg && <div className="mt-4"><Toast kind={msg.k}>{msg.t}</Toast></div>}
          <Button onClick={apply} loading={busy} className="mt-5 w-full" disabled={!amount}><Landmark size={16} /> Borrow {amount || "0"} ETH</Button>
        </Card>

        <Card className="p-6">
          <SectionTitle>Your loans</SectionTitle>
          {active.length === 0 && repaid.length === 0 ? (
            <Empty>No loans yet. Apply on the left to get funds instantly.</Empty>
          ) : (
            <div className="space-y-3">
              {active.map((l) => <LoanCard key={l.id} loan={l} onRepaid={() => { refresh(); refreshSum(); }} />)}
              {repaid.map((l) => (
                <div key={l.id} className="flex items-center justify-between rounded-xl border border-line bg-canvas px-4 py-3 text-sm">
                  <span className="text-sub">Loan of <Money units={l.principalUnits} /></span>
                  <Pill tone="pos">Repaid</Pill>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

function LoanCard({ loan, onRepaid }: { loan: LoanView; onRepaid: () => void }) {
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const repay = async (full?: boolean) => {
    setBusy(true); setErr(null);
    const pay = full ? (Number(loan.outstandingUnits) / 1e18).toString() : amount;
    try {
      const r = await fetch(`/api/loans/${loan.id}/repay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ amount: pay }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "failed");
      setAmount(""); onRepaid();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="rounded-xl border border-line p-4">
      <div className="flex items-start justify-between">
        <div>
          <div className="text-xs text-faint">Outstanding</div>
          <div className="text-xl font-semibold"><Money units={loan.outstandingUnits} frac={6} /></div>
        </div>
        <div className="text-right text-xs text-faint">
          <Pill tone="brand">{(loan.aprBps / 100).toFixed(1)}% APR</Pill>
          <div className="mt-1.5">borrowed <Money units={loan.principalUnits} /></div>
          <div>interest <Money units={loan.accruedInterestUnits} frac={6} /></div>
        </div>
      </div>
      <div className="mt-3 flex items-center gap-2">
        <div className="flex-1"><AmountInput value={amount} onChange={setAmount} placeholder="Repay amount" /></div>
        <Button variant="soft" onClick={() => repay(false)} loading={busy} disabled={!amount}>Repay</Button>
        <Button variant="ghost" onClick={() => repay(true)} loading={busy}>Pay off</Button>
      </div>
      {err && <p className="mt-2 text-xs text-neg">{err}</p>}
    </div>
  );
}
