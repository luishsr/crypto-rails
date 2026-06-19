"use client";

import clsx from "clsx";
import { type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from "react";
import { Loader2 } from "lucide-react";

export function Button({ variant = "primary", loading, className, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "ghost" | "soft"; loading?: boolean }) {
  const v = { primary: "btn-primary", ghost: "btn-ghost", soft: "btn-soft" }[variant];
  return (
    <button className={clsx("btn", v, className)} disabled={loading || rest.disabled} {...rest}>
      {loading && <Loader2 size={15} className="animate-spin" />} {children}
    </button>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="block">
      <div className="label mb-1.5">{label}</div>
      {children}
      {hint && <div className="mt-1 text-xs text-faint">{hint}</div>}
    </label>
  );
}

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input className="input" {...props} />;
}

export function AmountInput({ value, onChange, placeholder = "0.00", autoFocus }: { value: string; onChange: (v: string) => void; placeholder?: string; autoFocus?: boolean }) {
  return (
    <div className="relative">
      <input
        className="input pr-14 text-lg font-semibold tabular-nums"
        inputMode="decimal" value={value} placeholder={placeholder} autoFocus={autoFocus}
        onChange={(e) => onChange(e.target.value.replace(/[^0-9.]/g, ""))}
      />
      <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm font-medium text-faint">ETH</span>
    </div>
  );
}

export function Toast({ kind, children }: { kind: "ok" | "err"; children: ReactNode }) {
  return (
    <div className={clsx("animate-pop rounded-xl px-3.5 py-2.5 text-sm", kind === "ok" ? "bg-pos/10 text-pos" : "bg-neg/10 text-neg")}>
      {children}
    </div>
  );
}
