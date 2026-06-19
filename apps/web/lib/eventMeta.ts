type Tone = "default" | "accent" | "warn" | "danger" | "info" | "muted";

// How each event type reads in the feed: a short label and a colour tone.
export const EVENT_META: Record<string, { label: string; tone: Tone }> = {
  "chain.deposit.detected": { label: "Deposit detected", tone: "info" },
  "chain.deposit.confirmed": { label: "Deposit confirmed", tone: "accent" },
  "chain.reorg.detected": { label: "Reorg detected", tone: "danger" },
  "withdrawal.requested": { label: "Withdrawal requested", tone: "info" },
  "withdrawal.signed": { label: "Withdrawal signed", tone: "info" },
  "withdrawal.broadcast": { label: "Withdrawal broadcast", tone: "warn" },
  "withdrawal.confirmed": { label: "Withdrawal confirmed", tone: "accent" },
  "withdrawal.failed": { label: "Withdrawal failed", tone: "danger" },
  "signing.approval.granted": { label: "Approval granted", tone: "accent" },
  "ledger.posting.recorded": { label: "Ledger posting", tone: "muted" },
};

export function eventMeta(type: string): { label: string; tone: Tone } {
  return EVENT_META[type] ?? { label: type, tone: "default" };
}

export function relativeTime(iso: string): string {
  const d = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(d)) return "";
  if (d < 1000) return "now";
  if (d < 60_000) return `${Math.floor(d / 1000)}s ago`;
  if (d < 3_600_000) return `${Math.floor(d / 60_000)}m ago`;
  return `${Math.floor(d / 3_600_000)}h ago`;
}
