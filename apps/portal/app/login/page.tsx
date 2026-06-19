"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Field, Toast } from "@/components/controls";
import { ShieldCheck, Zap, PiggyBank } from "lucide-react";

export default function Login() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setBusy(true); setErr(null);
    try {
      const r = await fetch("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "Could not sign in");
      router.replace("/");
    } catch (e) { setErr((e as Error).message); setBusy(false); }
  };

  return (
    <div className="grid min-h-screen lg:grid-cols-2">
      {/* brand panel */}
      <div className="relative hidden flex-col justify-between overflow-hidden bg-brand p-12 text-white lg:flex">
        <div className="absolute -right-24 -top-24 h-96 w-96 rounded-full bg-white/10 blur-2xl" />
        <div className="absolute -bottom-32 -left-16 h-96 w-96 rounded-full bg-brand-dark/40 blur-2xl" />
        <div className="relative flex items-center gap-3">
          <div className="grid h-10 w-10 place-items-center rounded-xl bg-white/15 font-bold">CR</div>
          <span className="text-lg font-semibold">Crypto Rails</span>
        </div>
        <div className="relative space-y-6">
          <h1 className="text-4xl font-semibold leading-tight">Money that moves<br />at the speed of you.</h1>
          <p className="max-w-sm text-white/80">Hold and spend crypto, send instant payments, borrow when you need to, and grow your savings — all in one account.</p>
          <div className="space-y-3 pt-2 text-sm">
            <Feature icon={<Zap size={16} />} text="Instant payments between members — free" />
            <Feature icon={<PiggyBank size={16} />} text="Savings & investments earning up to 11.2% APY" />
            <Feature icon={<ShieldCheck size={16} />} text="Every movement settled on an auditable ledger" />
          </div>
        </div>
        <div className="relative text-xs text-white/50">Demo environment · funds are testnet ETH</div>
      </div>

      {/* form panel */}
      <div className="flex items-center justify-center p-6">
        <form onSubmit={submit} className="w-full max-w-sm space-y-5">
          <div className="lg:hidden mb-2 flex items-center gap-2 font-semibold"><div className="grid h-9 w-9 place-items-center rounded-xl bg-brand text-white font-bold">CR</div> Crypto Rails</div>
          <div>
            <h2 className="text-2xl font-semibold">Welcome</h2>
            <p className="mt-1 text-sm text-sub">Enter your name to open or access your account.</p>
          </div>
          <Field label="Your name" hint="No password needed — this is a demo. We'll create your account on first sign-in.">
            <Input placeholder="e.g. Alex Morgan" value={name} autoFocus onChange={(e) => setName(e.target.value)} />
          </Field>
          {err && <Toast kind="err">{err}</Toast>}
          <Button type="submit" loading={busy} className="w-full">Continue</Button>
          <div className="flex flex-wrap gap-2 pt-1">
            {["Alex Morgan", "Sam Rivera", "Jordan Lee"].map((n) => (
              <button key={n} type="button" onClick={() => setName(n)} className="rounded-full border border-line px-3 py-1 text-xs text-sub hover:border-brand hover:text-brand">{n}</button>
            ))}
          </div>
        </form>
      </div>
    </div>
  );
}

function Feature({ icon, text }: { icon: React.ReactNode; text: string }) {
  return <div className="flex items-center gap-3"><div className="grid h-7 w-7 place-items-center rounded-lg bg-white/15">{icon}</div> {text}</div>;
}
