"use client";

import { useMemo, useState } from "react";
import { Card, CardHead, Badge, Dot, PageHeader } from "@/components/ui";
import { EventFeed } from "@/components/event-feed";
import { useEventStream } from "@/lib/useEventStream";
import clsx from "clsx";

const GROUPS: { key: string; label: string; match: (t: string) => boolean }[] = [
  { key: "all", label: "All", match: () => true },
  { key: "deposit", label: "Deposits", match: (t) => t.startsWith("chain.deposit") },
  { key: "withdrawal", label: "Withdrawals", match: (t) => t.startsWith("withdrawal.") },
  { key: "signing", label: "Signing", match: (t) => t.startsWith("signing.") },
  { key: "ledger", label: "Ledger", match: (t) => t.startsWith("ledger.") },
  { key: "reorg", label: "Reorgs", match: (t) => t.includes("reorg") },
];

export default function Events() {
  const { events, connected } = useEventStream(500);
  const [g, setG] = useState("all");
  const active = GROUPS.find((x) => x.key === g) ?? GROUPS[0];
  const filtered = useMemo(() => events.filter((e) => active.match(e.eventType)), [events, active]);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Event feed"
        subtitle="The asynchronous backbone in real time — every fact published across all topics."
        actions={<Badge tone={connected ? "accent" : "warn"}><Dot tone={connected ? "accent" : "warn"} pulse /> {connected ? "connected" : "connecting…"}</Badge>}
      />

      <div className="flex flex-wrap gap-2">
        {GROUPS.map((grp) => (
          <button
            key={grp.key}
            onClick={() => setG(grp.key)}
            className={clsx(
              "rounded-lg border px-3 py-1.5 text-xs transition",
              g === grp.key ? "border-accent/40 bg-accent/10 text-accent" : "border-edge bg-panel-2 text-muted hover:text-ink",
            )}
          >
            {grp.label}
          </button>
        ))}
      </div>

      <Card>
        <CardHead title="Stream" right={<Badge tone="muted">{filtered.length} shown</Badge>} />
        <EventFeed events={filtered} />
      </Card>
    </div>
  );
}
