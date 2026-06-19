import clsx from "clsx";
import { type ReactNode } from "react";

export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={clsx("panel", className)}>{children}</div>;
}

export function CardHead({ title, sub, right }: { title: ReactNode; sub?: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-edge px-5 py-3.5">
      <div>
        <div className="text-sm font-semibold">{title}</div>
        {sub && <div className="mt-0.5 text-xs text-muted">{sub}</div>}
      </div>
      {right}
    </div>
  );
}

export function Stat({ label, value, hint, tone = "default" }: {
  label: string; value: ReactNode; hint?: ReactNode;
  tone?: "default" | "accent" | "warn" | "danger" | "info";
}) {
  const toneCls = {
    default: "text-ink", accent: "text-accent", warn: "text-warn", danger: "text-danger", info: "text-info",
  }[tone];
  return (
    <Card className="panel-pad">
      <div className="label">{label}</div>
      <div className={clsx("mt-1.5 font-mono text-2xl font-semibold tabular-nums", toneCls)}>{value}</div>
      {hint && <div className="mt-1 text-xs text-faint">{hint}</div>}
    </Card>
  );
}

type Tone = "default" | "accent" | "warn" | "danger" | "info" | "muted";
const BADGE: Record<Tone, string> = {
  default: "border-edge bg-panel-2 text-ink",
  accent: "border-accent/30 bg-accent/10 text-accent",
  warn: "border-warn/30 bg-warn/10 text-warn",
  danger: "border-danger/30 bg-danger/10 text-danger",
  info: "border-info/30 bg-info/10 text-info",
  muted: "border-edge bg-transparent text-muted",
};
export function Badge({ tone = "default", children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={clsx("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium", BADGE[tone], className)}>
      {children}
    </span>
  );
}

export function Dot({ tone = "muted", pulse }: { tone?: Tone; pulse?: boolean }) {
  const c = {
    default: "bg-muted", accent: "bg-accent", warn: "bg-warn", danger: "bg-danger", info: "bg-info", muted: "bg-faint",
  }[tone];
  return <span className={clsx("inline-block h-2 w-2 rounded-full", c, pulse && "animate-pulseDot")} />;
}

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={clsx("font-mono text-xs", className)}>{children}</span>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="px-5 py-10 text-center text-sm text-faint">{children}</div>;
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-muted">{subtitle}</p>}
      </div>
      {actions}
    </div>
  );
}
