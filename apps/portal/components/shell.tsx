"use client";

import { useEffect, useState } from "react";
import { useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import clsx from "clsx";
import { Home, Wallet, Send, Landmark, TrendingUp, Receipt, LogOut, Loader2 } from "lucide-react";

const NAV = [
  { href: "/", label: "Home", icon: Home },
  { href: "/wallet", label: "Wallet", icon: Wallet },
  { href: "/pay", label: "Payments", icon: Send },
  { href: "/loans", label: "Loans", icon: Landmark },
  { href: "/invest", label: "Invest", icon: TrendingUp },
  { href: "/activity", label: "Activity", icon: Receipt },
];

type Me = { customer: { userId: string; displayName: string } | null };

export function Shell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const path = usePathname();
  const [me, setMe] = useState<Me["customer"] | null | undefined>(undefined);

  useEffect(() => {
    fetch("/api/auth/me", { cache: "no-store" })
      .then((r) => r.json())
      .then((j: Me) => {
        if (!j.customer) router.replace("/login");
        else setMe(j.customer);
      })
      .catch(() => router.replace("/login"));
  }, [router]);

  if (me === undefined) {
    return <div className="grid min-h-screen place-items-center"><Loader2 className="animate-spin text-brand" /></div>;
  }

  const logout = async () => { await fetch("/api/auth/logout", { method: "POST" }); router.replace("/login"); };
  const initials = (me?.displayName ?? "?").split(" ").map((s) => s[0]).join("").slice(0, 2).toUpperCase();

  return (
    <div className="mx-auto flex min-h-screen max-w-6xl gap-6 px-4 py-6 md:px-6">
      <aside className="sticky top-6 hidden h-[calc(100vh-3rem)] w-56 shrink-0 flex-col md:flex">
        <Link href="/" className="mb-7 flex items-center gap-2.5 px-2">
          <div className="grid h-9 w-9 place-items-center rounded-xl bg-brand text-white shadow-brand font-bold">CR</div>
          <div className="text-[15px] font-semibold">Crypto Rails</div>
        </Link>
        <nav className="flex flex-1 flex-col gap-1">
          {NAV.map(({ href, label, icon: Icon }) => {
            const active = href === "/" ? path === "/" : path.startsWith(href);
            return (
              <Link key={href} href={href}
                className={clsx("flex items-center gap-3 rounded-xl px-3.5 py-2.5 text-sm font-medium transition",
                  active ? "bg-brand text-white shadow-brand" : "text-sub hover:bg-card hover:text-ink")}>
                <Icon size={18} /> {label}
              </Link>
            );
          })}
        </nav>
        <div className="mt-4 flex items-center gap-3 rounded-xl border border-line bg-card p-3">
          <div className="grid h-9 w-9 place-items-center rounded-full bg-brand-soft text-sm font-semibold text-brand">{initials}</div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium">{me?.displayName}</div>
            <div className="truncate text-xs text-faint">@{me?.userId}</div>
          </div>
          <button onClick={logout} className="text-faint transition hover:text-neg" title="Sign out"><LogOut size={16} /></button>
        </div>
      </aside>

      <main className="min-w-0 flex-1 animate-rise pb-16">
        {/* mobile top bar */}
        <div className="mb-4 flex items-center justify-between md:hidden">
          <div className="flex items-center gap-2 font-semibold"><div className="grid h-8 w-8 place-items-center rounded-lg bg-brand text-white text-xs font-bold">CR</div> Crypto Rails</div>
          <button onClick={logout} className="text-faint"><LogOut size={18} /></button>
        </div>
        {children}
        {/* mobile bottom nav */}
        <nav className="fixed inset-x-0 bottom-0 z-10 flex justify-around border-t border-line bg-card/95 px-2 py-2 backdrop-blur md:hidden">
          {NAV.map(({ href, label, icon: Icon }) => {
            const active = href === "/" ? path === "/" : path.startsWith(href);
            return <Link key={href} href={href} className={clsx("flex flex-col items-center gap-0.5 px-2 py-1 text-[10px]", active ? "text-brand" : "text-faint")}><Icon size={18} /> {label}</Link>;
          })}
        </nav>
      </main>
    </div>
  );
}
