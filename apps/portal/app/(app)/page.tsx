"use client";

import Link from "next/link";
import { Card, Money, SectionTitle, Empty } from "@/components/ui";
import { ActivityRow } from "@/components/activity-row";
import { usePoll } from "@/lib/usePoll";
import { Plus, Send, Landmark, TrendingUp, ArrowUpRight } from "lucide-react";
import type { Activity } from "@/lib/store";

type Summary = {
  customer: { displayName: string };
  balance: { available: { units: string }; reserved: { units: string }; pendingIncoming: { units: string } };
  investedValueUnits: string;
  loansOutstandingUnits: string;
  netWorthUnits: string;
  counts: { positions: number; loans: number };
  recent: Activity[];
};

const ACTIONS = [
  { href: "/wallet", label: "Add money", icon: Plus },
  { href: "/pay", label: "Send", icon: Send },
  { href: "/loans", label: "Borrow", icon: Landmark },
  { href: "/invest", label: "Invest", icon: TrendingUp },
];

export default function Home() {
  const { data } = usePoll<Summary>("/api/summary", 3000);
  const firstName = data?.customer.displayName.split(" ")[0] ?? "";
  const reserved = data ? BigInt(data.balance.reserved.units) : 0n;
  const pending = data ? BigInt(data.balance.pendingIncoming.units) : 0n;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Hi {firstName} 👋</h1>
        <p className="mt-1 text-sm text-sub">Here&apos;s your money at a glance.</p>
      </div>

      {/* net worth hero */}
      <Card className="overflow-hidden bg-brand text-white">
        <div className="relative p-6">
          <div className="absolute -right-16 -top-16 h-56 w-56 rounded-full bg-white/10 blur-2xl" />
          <div className="relative">
            <div className="text-xs font-medium uppercase tracking-wide text-white/70">Total balance</div>
            <div className="mt-1 text-4xl font-semibold tabular-nums">
              <Money units={data?.netWorthUnits} className="text-white" frac={4} />
            </div>
            <div className="mt-5 grid grid-cols-3 gap-3 text-sm">
              <HeroStat label="Available" units={data?.balance.available.units} />
              <HeroStat label="Invested" units={data?.investedValueUnits} />
              <HeroStat label="Loans owed" units={data ? "-" + data.loansOutstandingUnits.replace(/^-/, "") : undefined} />
            </div>
          </div>
        </div>
      </Card>

      {(reserved > 0n || pending > 0n) && (
        <div className="flex flex-wrap gap-3 text-xs">
          {pending > 0n && <span className="rounded-full bg-pos/10 px-3 py-1 text-pos">+ <Money units={pending.toString()} /> arriving</span>}
          {reserved > 0n && <span className="rounded-full bg-warn/10 px-3 py-1 text-warn"><Money units={reserved.toString()} /> being sent</span>}
        </div>
      )}

      {/* quick actions */}
      <div className="grid grid-cols-4 gap-3">
        {ACTIONS.map(({ href, label, icon: Icon }) => (
          <Link key={href} href={href} className="card flex flex-col items-center gap-2 py-4 transition hover:border-brand hover:shadow-brand">
            <div className="grid h-11 w-11 place-items-center rounded-full bg-brand-soft text-brand"><Icon size={20} /></div>
            <span className="text-xs font-medium">{label}</span>
          </Link>
        ))}
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <Card className="p-5 lg:col-span-2">
          <SectionTitle action={<Link href="/activity" className="text-xs font-medium text-brand">See all</Link>}>Recent activity</SectionTitle>
          {!data || data.recent.length === 0 ? (
            <Empty>No activity yet. Add money to get started.</Empty>
          ) : (
            <div className="divide-y divide-line">{data.recent.map((a) => <ActivityRow key={a.id} a={a} />)}</div>
          )}
        </Card>

        <div className="space-y-5">
          <Card className="p-5">
            <SectionTitle action={<Link href="/invest" className="text-xs font-medium text-brand">Manage</Link>}>Investments</SectionTitle>
            <div className="text-2xl font-semibold"><Money units={data?.investedValueUnits} /></div>
            <div className="mt-1 text-xs text-faint">{data?.counts.positions ?? 0} active {data?.counts.positions === 1 ? "position" : "positions"}</div>
            <Link href="/invest" className="mt-4 flex items-center gap-1 text-sm font-medium text-brand">Grow your savings <ArrowUpRight size={14} /></Link>
          </Card>
          <Card className="p-5">
            <SectionTitle action={<Link href="/loans" className="text-xs font-medium text-brand">Manage</Link>}>Loans</SectionTitle>
            <div className="text-2xl font-semibold"><Money units={data?.loansOutstandingUnits} /></div>
            <div className="mt-1 text-xs text-faint">{data?.counts.loans ?? 0} active {data?.counts.loans === 1 ? "loan" : "loans"} outstanding</div>
            <Link href="/loans" className="mt-4 flex items-center gap-1 text-sm font-medium text-brand">Borrow from 7.9% APR <ArrowUpRight size={14} /></Link>
          </Card>
        </div>
      </div>
    </div>
  );
}

function HeroStat({ label, units }: { label: string; units: string | undefined }) {
  return (
    <div className="rounded-xl bg-white/10 p-3">
      <div className="text-[11px] text-white/70">{label}</div>
      <div className="mt-0.5 font-semibold"><Money units={units} className="text-white" frac={3} /></div>
    </div>
  );
}
