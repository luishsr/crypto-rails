"use client";

import clsx from "clsx";
import { useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type SelectHTMLAttributes } from "react";
import { Check, Copy, Loader2 } from "lucide-react";

export function Button({
  variant = "primary", loading, className, children, ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "ghost" | "danger"; loading?: boolean }) {
  const base = "inline-flex items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50";
  const styles = {
    primary: "bg-accent/15 text-accent ring-1 ring-inset ring-accent/30 hover:bg-accent/25",
    ghost: "bg-panel-2 text-ink ring-1 ring-inset ring-edge hover:bg-edge/60",
    danger: "bg-danger/15 text-danger ring-1 ring-inset ring-danger/30 hover:bg-danger/25",
  }[variant];
  return (
    <button className={clsx(base, styles, className)} disabled={loading || rest.disabled} {...rest}>
      {loading && <Loader2 size={14} className="animate-spin" />}
      {children}
    </button>
  );
}

export function TextInput({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={clsx(
        "w-full rounded-lg border border-edge bg-panel-2 px-3 py-2 text-sm text-ink placeholder:text-faint",
        "outline-none focus:border-accent/50 focus:ring-2 focus:ring-accent/20",
        className,
      )}
      {...rest}
    />
  );
}

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={clsx(
        "w-full rounded-lg border border-edge bg-panel-2 px-3 py-2 text-sm text-ink",
        "outline-none focus:border-accent/50 focus:ring-2 focus:ring-accent/20",
        className,
      )}
      {...rest}
    >
      {children}
    </select>
  );
}

export function Label({ children }: { children: React.ReactNode }) {
  return <div className="mb-1.5 text-[11px] uppercase tracking-wider text-faint">{children}</div>;
}

export function CopyButton({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      onClick={() => { navigator.clipboard.writeText(value); setDone(true); setTimeout(() => setDone(false), 1200); }}
      className="text-faint transition hover:text-ink"
      title="Copy"
    >
      {done ? <Check size={13} className="text-accent" /> : <Copy size={13} />}
    </button>
  );
}
