"use client";

import { Badge, Dot, Mono, Empty } from "./ui";
import { eventMeta, relativeTime } from "@/lib/eventMeta";
import { formatMoney, shortHex } from "@/lib/money";
import type { FeedEvent } from "@/lib/types";
import type { Money } from "@/lib/types";

function summarize(e: FeedEvent): string {
  const p = e.payload as Record<string, unknown>;
  const parts: string[] = [];
  if (p.userId) parts.push(String(p.userId));
  if (p.amount) parts.push(formatMoney(p.amount as Money));
  if (p.actualNetworkFee) parts.push(`fee ${formatMoney(p.actualNetworkFee as Money)}`);
  if (p.txHash) parts.push(shortHex(String(p.txHash)));
  else if (p.withdrawalId) parts.push(String(p.withdrawalId));
  if (p.reason) parts.push(String(p.reason));
  if (p.confirmations !== undefined) parts.push(`${p.confirmations}/${p.requiredConfirmations} conf`);
  return parts.join("  ·  ");
}

export function EventRow({ e }: { e: FeedEvent }) {
  const m = eventMeta(e.eventType);
  return (
    <div className="flex items-center gap-3 border-b border-edge/60 px-4 py-2.5 last:border-0 animate-slideIn">
      <Dot tone={m.tone} />
      <Badge tone={m.tone} className="w-[150px] shrink-0 justify-start">{m.label}</Badge>
      <Mono className="flex-1 truncate text-muted">{summarize(e) || <span className="text-faint">—</span>}</Mono>
      <span className="shrink-0 text-[11px] text-faint">{relativeTime(e.occurredAt)}</span>
    </div>
  );
}

export function EventFeed({ events, emptyHint }: { events: FeedEvent[]; emptyHint?: string }) {
  if (events.length === 0) {
    return <Empty>{emptyHint ?? "Waiting for events… trigger a deposit or withdrawal to see the backbone light up."}</Empty>;
  }
  return (
    <div className="max-h-[460px] overflow-y-auto">
      {events.map((e, i) => <EventRow key={e.eventId || i} e={e} />)}
    </div>
  );
}
