"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";
import {
  LayoutDashboard, Wallet, ArrowDownToLine, ArrowUpFromLine,
  ShieldCheck, Network, Radio,
} from "lucide-react";

const NAV = [
  { href: "/", label: "Overview", icon: LayoutDashboard },
  { href: "/accounts", label: "Accounts", icon: Wallet },
  { href: "/deposit", label: "Deposit", icon: ArrowDownToLine },
  { href: "/withdraw", label: "Withdraw", icon: ArrowUpFromLine },
  { href: "/custody", label: "Custody", icon: ShieldCheck },
  { href: "/network", label: "Network", icon: Network },
  { href: "/events", label: "Event feed", icon: Radio },
];

export function Sidebar() {
  const path = usePathname();
  return (
    <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-r border-edge bg-panel/60 px-3 py-5 md:flex">
      <Link href="/" className="mb-6 flex items-center gap-2.5 px-2">
        <div className="grid h-8 w-8 place-items-center rounded-lg bg-accent/15 text-accent shadow-glow">
          <span className="font-mono text-sm font-bold">CR</span>
        </div>
        <div className="leading-tight">
          <div className="text-sm font-semibold">Crypto Rails</div>
          <div className="text-[10px] uppercase tracking-wider text-faint">Ops Console</div>
        </div>
      </Link>

      <nav className="flex flex-col gap-1">
        {NAV.map(({ href, label, icon: Icon }) => {
          const active = href === "/" ? path === "/" : path.startsWith(href);
          return (
            <Link
              key={href}
              href={href}
              className={clsx(
                "flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition",
                active
                  ? "bg-accent/10 text-ink shadow-[inset_2px_0_0_0_theme(colors.accent)]"
                  : "text-muted hover:bg-panel-2 hover:text-ink",
              )}
            >
              <Icon size={16} className={active ? "text-accent" : ""} />
              {label}
            </Link>
          );
        })}
      </nav>

      <div className="mt-auto px-2 pt-4 text-[10px] leading-relaxed text-faint">
        Bridging a synchronous Go ledger with asynchronous blockchains over an
        event backbone.
      </div>
    </aside>
  );
}
