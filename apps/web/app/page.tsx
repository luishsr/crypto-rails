"use client";

import Link from "next/link";
import { Card, CardHead, Stat, Badge, Dot, PageHeader } from "@/components/ui";
import { EventFeed } from "@/components/event-feed";
import { useEventStream } from "@/lib/useEventStream";
import { usePoll } from "@/lib/usePoll";
import { formatUnits } from "@/lib/money";
import type { ServiceHealth, Balance, UserRow } from "@/lib/types";

type Health = { services: ServiceHealth[] };
type Users = { users: (UserRow & { balance: Balance | null })[] };

function sum(users: Users["users"] | undefined, pick: (b: Balance) => string): bigint {
  return (users ?? []).reduce((acc, u) => acc + (u.balance ? BigInt(pick(u.balance).replace(/^-/, "")) : 0n), 0n);
}

export default function Overview() {
  const { events, connected } = useEventStream();
  const { data: health } = usePoll<Health>("/api/health", 5000);
  const { data: users } = usePoll<Users>("/api/users", 4000);
  const { data: chain } = usePoll<{ blockNumber: number | null }>("/api/chain", 4000);

  const up = health?.services.filter((s) => s.ok).length ?? 0;
  const total = health?.services.length ?? 0;
  const custodied = sum(users?.users, (b) => b.available.units);
  const inflight = sum(users?.users, (b) => b.reserved.units);
  const pending = sum(users?.users, (b) => b.pendingIncoming.units);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Overview"
        subtitle="Bridging a synchronous Go ledger with asynchronous blockchains over an event backbone."
        actions={
          <Badge tone={connected ? "accent" : "warn"}>
            <Dot tone={connected ? "accent" : "warn"} pulse /> {connected ? "live feed connected" : "connecting…"}
          </Badge>
        }
      />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Custodied (available)" value={`${formatUnits(custodied.toString(), 18, 4)}`} hint="ETH across user wallets" tone="accent" />
        <Stat label="In-flight (reserved)" value={formatUnits(inflight.toString(), 18, 4)} hint="withdrawals being settled" tone="warn" />
        <Stat label="Pending incoming" value={formatUnits(pending.toString(), 18, 4)} hint="deposits awaiting finality" tone="info" />
        <Stat label="Services healthy" value={`${up}/${total}`} hint={`chain at block ${chain?.blockNumber ?? "—"}`} tone={up === total && total > 0 ? "accent" : "warn"} />
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHead
            title="Live event feed"
            sub="Every value-bearing fact on the Kafka backbone, in real time"
            right={<Badge tone="muted">{events.length} events</Badge>}
          />
          <EventFeed events={events} />
        </Card>

        <Card>
          <CardHead title="Services" sub="sync (gRPC/HTTP) + async (Kafka)" />
          <div className="divide-y divide-edge/60">
            {(health?.services ?? []).map((s) => (
              <div key={s.name} className="flex items-center justify-between px-5 py-2.5">
                <div className="flex items-center gap-2.5">
                  <Dot tone={s.ok ? "accent" : "danger"} pulse={s.ok} />
                  <span className="font-mono text-xs">{s.name}</span>
                </div>
                <Badge tone={s.ok ? "accent" : "danger"}>
                  {s.ok ? "up" : s.detail ?? "down"}
                  <span className="ml-1 text-faint">· {s.kind}</span>
                </Badge>
              </div>
            ))}
            {!health && <div className="px-5 py-8 text-center text-sm text-faint">probing services…</div>}
          </div>
        </Card>
      </div>

      <Card className="panel-pad">
        <div className="mb-3 text-sm font-semibold">Try it</div>
        <div className="grid gap-3 text-sm text-muted sm:grid-cols-3">
          <Link href="/accounts" className="rounded-lg border border-edge bg-panel-2 p-4 transition hover:border-accent/40">
            <div className="font-medium text-ink">1 · Create an account</div>
            <p className="mt-1 text-xs">Provision a ledger wallet and derive a deposit address.</p>
          </Link>
          <Link href="/deposit" className="rounded-lg border border-edge bg-panel-2 p-4 transition hover:border-accent/40">
            <div className="font-medium text-ink">2 · Deposit</div>
            <p className="mt-1 text-xs">Send a real on-chain deposit and watch it credit the ledger.</p>
          </Link>
          <Link href="/withdraw" className="rounded-lg border border-edge bg-panel-2 p-4 transition hover:border-accent/40">
            <div className="font-medium text-ink">3 · Withdraw</div>
            <p className="mt-1 text-xs">Run the saga: reserve → sign → broadcast → commit.</p>
          </Link>
        </div>
      </Card>
    </div>
  );
}
