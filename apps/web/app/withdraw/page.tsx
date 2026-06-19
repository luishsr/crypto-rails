"use client";

import { useMemo, useState } from "react";
import { Card, CardHead, Badge, Dot, Mono, Stat, PageHeader } from "@/components/ui";
import { Button, TextInput, Label } from "@/components/controls";
import { UserPicker } from "@/components/user-picker";
import { useEventStream } from "@/lib/useEventStream";
import { usePoll } from "@/lib/usePoll";
import { formatMoney, shortHex } from "@/lib/money";
import type { Balance, FeedEvent, Money } from "@/lib/types";
import { ArrowUpFromLine } from "lucide-react";

const DEFAULT_DEST = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // anvil account #1

export default function Withdraw() {
  const [userId, setUserId] = useState("");
  const [amount, setAmount] = useState("0.4");
  const [dest, setDest] = useState(DEFAULT_DEST);
  const [busy, setBusy] = useState(false);
  const [wid, setWid] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const { events } = useEventStream();
  const { data: bal } = usePoll<{ balance: Balance }>(userId ? `/api/users/${userId}/balance` : "/api/health", 2000);

  const mine = useMemo<FeedEvent[]>(
    () => (wid ? events.filter((e) => (e.payload as { withdrawalId?: string }).withdrawalId === wid) : []),
    [events, wid],
  );
  const has = (t: string) => mine.find((e) => e.eventType === t);
  const broadcast = has("withdrawal.broadcast");
  const confirmed = has("withdrawal.confirmed");
  const failed = has("withdrawal.failed");

  const submit = async () => {
    setBusy(true); setErr(null); setWid(null);
    try {
      const r = await fetch("/api/withdraw", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId, amount, toAddress: dest }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "failed");
      setWid(j.withdrawalId);
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };

  const txHash = (broadcast?.payload as { txHash?: string })?.txHash
    ?? (confirmed?.payload as { txHash?: string })?.txHash;
  const fee = (confirmed?.payload as { actualNetworkFee?: Money })?.actualNetworkFee;
  const reason = (failed?.payload as { reason?: string; detail?: string });

  const stages = [
    { k: "requested", label: "Requested", done: !!wid, active: false, tone: "info" as const, note: wid ?? "publish withdrawal.requested" },
    { k: "reservesign", label: "Reserved & signed", done: !!broadcast || !!confirmed, active: !!wid && !broadcast && !confirmed && !failed, tone: "info" as const, note: "ledger reserve → policy → MPC hot signature" },
    { k: "broadcast", label: "Broadcast on-chain", done: !!broadcast || !!confirmed, active: false, tone: "warn" as const, note: txHash ? shortHex(txHash) : "submit signed tx via node-gateway" },
    { k: "confirmed", label: "Confirmed & committed", done: !!confirmed, active: !!broadcast && !confirmed && !failed, tone: "accent" as const, note: fee ? `reservation committed · fee ${formatMoney(fee, 6)}` : "commit reservation at finality" },
  ];

  return (
    <div className="space-y-5">
      <PageHeader title="Withdraw" subtitle="Run the two-phase withdrawal saga and watch it settle on-chain in real time." />

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <Card className="panel-pad space-y-4">
          <UserPicker value={userId} onChange={(id) => { setUserId(id); setWid(null); }} />
          <div className="flex gap-3">
            <div className="w-[160px]">
              <Label>Amount (ETH)</Label>
              <TextInput value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
            </div>
            <div className="flex-1">
              <Label>Destination</Label>
              <TextInput value={dest} onChange={(e) => setDest(e.target.value)} className="font-mono text-xs" />
            </div>
          </div>
          <Button onClick={submit} loading={busy} disabled={!userId}>
            <ArrowUpFromLine size={15} /> Request withdrawal
          </Button>
          {err && <p className="text-xs text-danger">{err}</p>}
          <p className="text-xs text-faint">
            Amounts &lt; 1 ETH route to the <Mono>hot</Mono> tier (automated MPC). Larger amounts escalate to warm/cold and wait
            on an approval quorum.
          </p>
        </Card>

        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <Stat label="Available" value={formatMoney(bal?.balance?.available, 4)} tone="accent" />
            <Stat label="Reserved" value={formatMoney(bal?.balance?.reserved, 4)} tone="warn" hint="held during settlement" />
          </div>
          <Card>
            <CardHead
              title="Saga"
              sub={wid ?? "submit a withdrawal to begin"}
              right={failed ? <Badge tone="danger">failed</Badge> : confirmed ? <Badge tone="accent">settled</Badge> : wid ? <Badge tone="warn"><Dot tone="warn" pulse /> running</Badge> : undefined}
            />
            <div className="space-y-1 p-4">
              {stages.map((s) => (
                <div key={s.k} className="flex items-center gap-3 rounded-lg px-2 py-2">
                  <Dot tone={s.done ? s.tone : s.active ? "warn" : "muted"} pulse={s.active} />
                  <div className="flex-1">
                    <div className={s.done || s.active ? "text-sm text-ink" : "text-sm text-faint"}>{s.label}</div>
                    <Mono className="text-faint">{s.note}</Mono>
                  </div>
                  {s.done && <Badge tone={s.tone}>done</Badge>}
                  {s.active && <Badge tone="warn">…</Badge>}
                </div>
              ))}
              {failed && (
                <div className="mt-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
                  {reason?.reason}: {reason?.detail} — ledger reservation released (funds returned).
                </div>
              )}
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
