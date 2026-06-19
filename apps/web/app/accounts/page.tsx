"use client";

import { useState } from "react";
import { Card, CardHead, Badge, Empty, Mono, PageHeader } from "@/components/ui";
import { Button, TextInput, Label, CopyButton } from "@/components/controls";
import { usePoll } from "@/lib/usePoll";
import { formatMoney, shortHex, isZero } from "@/lib/money";
import type { Balance, UserRow } from "@/lib/types";
import { UserPlus } from "lucide-react";

type Users = { users: (UserRow & { balance: Balance | null })[] };

export default function Accounts() {
  const { data, refresh } = usePoll<Users>("/api/users", 3000);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const create = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await fetch("/api/users", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: name || undefined }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "failed");
      setName("");
      refresh();
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };

  const users = data?.users ?? [];

  return (
    <div className="space-y-5">
      <PageHeader title="Accounts" subtitle="Customer wallets in the double-entry ledger, with their derived deposit addresses." />

      <Card className="panel-pad">
        <Label>Provision a new customer wallet</Label>
        <div className="flex flex-wrap items-center gap-3">
          <TextInput
            placeholder="user id (optional — auto-generated)"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && create()}
            className="max-w-xs"
          />
          <Button onClick={create} loading={busy}><UserPlus size={15} /> Create account</Button>
          {err && <span className="text-xs text-danger">{err}</span>}
        </div>
        <p className="mt-2 text-xs text-faint">
          Provisions an <Mono>acct:&lt;user&gt;:ETH</Mono> wallet in the ledger and derives a per-user deposit address from the wallet service (xpub — no private keys).
        </p>
      </Card>

      <Card>
        <CardHead title="Customer wallets" right={<Badge tone="muted">{users.length} accounts</Badge>} />
        {users.length === 0 ? (
          <Empty>No accounts yet. Create one above to begin.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-[11px] uppercase tracking-wider text-faint">
                <tr className="border-b border-edge">
                  <th className="px-5 py-2.5 font-medium">User</th>
                  <th className="px-5 py-2.5 font-medium">Deposit address</th>
                  <th className="px-5 py-2.5 text-right font-medium">Available</th>
                  <th className="px-5 py-2.5 text-right font-medium">Reserved</th>
                  <th className="px-5 py-2.5 text-right font-medium">Pending</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.userId} className="border-b border-edge/50 last:border-0 hover:bg-panel-2/50">
                    <td className="px-5 py-3">
                      <div className="font-medium">{u.userId}</div>
                      <Mono className="text-faint">{u.derivationPath}</Mono>
                    </td>
                    <td className="px-5 py-3">
                      <div className="flex items-center gap-2">
                        <Mono className="text-muted">{shortHex(u.address, 10, 6)}</Mono>
                        <CopyButton value={u.address} />
                      </div>
                    </td>
                    <td className="px-5 py-3 text-right font-mono tabular-nums">
                      <span className={isZero(u.balance?.available) ? "text-faint" : "text-accent"}>
                        {formatMoney(u.balance?.available)}
                      </span>
                    </td>
                    <td className="px-5 py-3 text-right font-mono tabular-nums text-warn">
                      {isZero(u.balance?.reserved) ? <span className="text-faint">—</span> : formatMoney(u.balance?.reserved)}
                    </td>
                    <td className="px-5 py-3 text-right font-mono tabular-nums text-info">
                      {isZero(u.balance?.pendingIncoming) ? <span className="text-faint">—</span> : formatMoney(u.balance?.pendingIncoming)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
