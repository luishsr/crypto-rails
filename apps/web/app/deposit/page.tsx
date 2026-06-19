"use client";

import { useMemo, useState } from "react";
import { Card, CardHead, Badge, Dot, Mono, Stat, PageHeader } from "@/components/ui";
import { Button, TextInput, Label } from "@/components/controls";
import { UserPicker } from "@/components/user-picker";
import { useEventStream } from "@/lib/useEventStream";
import { usePoll } from "@/lib/usePoll";
import { formatMoney, shortHex } from "@/lib/money";
import type { Balance } from "@/lib/types";
import { ArrowDownToLine } from "lucide-react";

export default function Deposit() {
  const [userId, setUserId] = useState("");
  const [amount, setAmount] = useState("1");
  const [busy, setBusy] = useState(false);
  const [tx, setTx] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const { events } = useEventStream();
  const { data: bal } = usePoll<{ balance: Balance }>(userId ? `/api/users/${userId}/balance` : "/api/health", 2500);

  const mine = useMemo(
    () => events.filter((e) => (e.payload as { userId?: string }).userId === userId && e.eventType.startsWith("chain.deposit")),
    [events, userId],
  );
  const detected = mine.some((e) => e.eventType === "chain.deposit.detected");
  const confirmed = mine.some((e) => e.eventType === "chain.deposit.confirmed");

  const deposit = async () => {
    setBusy(true); setErr(null); setTx(null);
    try {
      const r = await fetch("/api/deposit", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId, amount }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "failed");
      setTx(j.txHash);
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };

  const steps = [
    { k: "sent", label: "Sent on-chain", done: !!tx, tone: "info" as const, note: tx ? shortHex(tx) : "broadcast to the devnet" },
    { k: "detected", label: "Detected — pending credited", done: detected, tone: "info" as const, note: "indexer saw it; ledger pending_incoming" },
    { k: "confirmed", label: "Confirmed — spendable", done: confirmed, tone: "accent" as const, note: "reached finality; swept to available" },
  ];

  return (
    <div className="space-y-5">
      <PageHeader title="Deposit" subtitle="Send a real on-chain deposit and watch the indexer credit the ledger." />

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <Card className="panel-pad space-y-4">
          <UserPicker value={userId} onChange={(id) => { setUserId(id); setTx(null); }} />
          <div>
            <Label>Amount (ETH)</Label>
            <TextInput value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" className="max-w-[200px]" />
          </div>
          <Button onClick={deposit} loading={busy} disabled={!userId}>
            <ArrowDownToLine size={15} /> Simulate on-chain deposit
          </Button>
          {err && <p className="text-xs text-danger">{err}</p>}
          <p className="text-xs text-faint">
            Sends ETH from the devnet faucet to the customer&apos;s deposit address. From there the flow is identical to a real
            deposit: detect → credit pending → confirm at finality → spendable.
          </p>
        </Card>

        <div className="space-y-4">
          <Stat
            label="Available balance"
            value={formatMoney(bal?.balance?.available, 6)}
            hint={userId ? `pending ${formatMoney(bal?.balance?.pendingIncoming, 4)}` : "select a customer"}
            tone="accent"
          />
          <Card>
            <CardHead title="Progress" sub={userId ? userId : "select a customer to begin"} />
            <div className="space-y-1 p-4">
              {steps.map((s) => (
                <div key={s.k} className="flex items-center gap-3 rounded-lg px-2 py-2">
                  <Dot tone={s.done ? s.tone : "muted"} pulse={s.done && s.k !== "confirmed"} />
                  <div className="flex-1">
                    <div className={s.done ? "text-sm text-ink" : "text-sm text-faint"}>{s.label}</div>
                    <Mono className="text-faint">{s.note}</Mono>
                  </div>
                  {s.done && <Badge tone={s.tone}>done</Badge>}
                </div>
              ))}
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
