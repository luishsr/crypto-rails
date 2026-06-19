"use client";

import { Card, CardHead, Badge, Mono, Empty, PageHeader, Stat } from "@/components/ui";
import { usePoll } from "@/lib/usePoll";
import { formatUnits } from "@/lib/money";
import { relativeTime } from "@/lib/eventMeta";
import { Snowflake, Flame, Thermometer } from "lucide-react";

type Policy = { tier: string; maxPerTxMinor?: string; maxDailyMinor?: string; requiredApprovals?: number; requireAllowlist?: boolean; unavailable?: boolean };
type Custody = { policies: Policy[]; audit: { ts: string; kind: string; detail?: string; approvalId?: string }[] };

const TIER = {
  hot: { icon: Flame, tone: "danger" as const, blurb: "Online MPC · automated within caps · smallest blast radius" },
  warm: { icon: Thermometer, tone: "warn" as const, blurb: "Online MPC · approver quorum required" },
  cold: { icon: Snowflake, tone: "info" as const, blurb: "Air-gapped HSM · manual ceremony" },
};

export default function Custody() {
  const { data } = usePoll<Custody>("/api/custody", 6000);
  const policies = data?.policies ?? [];

  return (
    <div className="space-y-5">
      <PageHeader title="Custody" subtitle="Hot / warm / cold key tiers, the signing policy engine, and the approvals audit trail." />

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {(["hot", "warm", "cold"] as const).map((t) => {
          const p = policies.find((x) => x.tier === t);
          const meta = TIER[t];
          const Icon = meta.icon;
          return (
            <Card key={t} className="panel-pad">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Icon size={16} className={`text-${meta.tone === "danger" ? "danger" : meta.tone === "warn" ? "warn" : "info"}`} />
                  <span className="font-semibold capitalize">{t}</span>
                </div>
                <Badge tone={meta.tone}>tier</Badge>
              </div>
              <p className="mt-2 text-xs text-faint">{meta.blurb}</p>
              <div className="mt-4 space-y-2 text-sm">
                <Row k="Max / tx" v={p?.maxPerTxMinor ? `${formatUnits(p.maxPerTxMinor, 18, 4)} ETH` : "—"} />
                <Row k="Max / day" v={p?.maxDailyMinor ? `${formatUnits(p.maxDailyMinor, 18, 4)} ETH` : "—"} />
                <Row k="Approvals" v={p?.requiredApprovals != null ? String(p.requiredApprovals) : "—"} />
                <Row k="Allowlist" v={p?.requireAllowlist ? "required" : "open"} />
              </div>
              {p?.unavailable && <div className="mt-3 text-xs text-faint">policy service unavailable</div>}
            </Card>
          );
        })}
      </div>

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Stat label="Fail-safes" value="6" hint="cap · velocity · allowlist · dual-control · fat-finger · gas-spike" />
        <Stat label="Kill switch" value="armed" tone="accent" hint="halts all signing instantly" />
        <Stat label="Signature scheme" value="t-of-n" tone="info" hint="threshold ECDSA (hot/warm)" />
        <Stat label="Anti-replay" value="bound" hint="one signature per payload/nonce" />
      </div>

      <Card>
        <CardHead title="Approvals audit log" sub="append-only — every signing decision, for compliance" />
        {(!data || data.audit.length === 0) ? (
          <Empty>No signing activity yet. Hot-tier withdrawals sign automatically; warm/cold appear here on approval.</Empty>
        ) : (
          <div className="divide-y divide-edge/60">
            {data.audit.map((a, i) => (
              <div key={i} className="flex items-center justify-between px-5 py-2.5">
                <div className="flex items-center gap-3">
                  <Badge tone="muted">{a.kind}</Badge>
                  <Mono className="text-muted">{a.detail ?? a.approvalId ?? ""}</Mono>
                </div>
                <span className="text-[11px] text-faint">{relativeTime(a.ts)}</span>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-faint">{k}</span>
      <span className="font-mono tabular-nums">{v}</span>
    </div>
  );
}
