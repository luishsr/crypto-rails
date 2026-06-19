"use client";

import { useEffect, useState } from "react";
import { Activity, Box } from "lucide-react";

type Health = { healthy: number; total: number };

export function Topbar() {
  const [block, setBlock] = useState<number | null>(null);
  const [health, setHealth] = useState<Health | null>(null);

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const [c, h] = await Promise.all([
          fetch("/api/chain", { cache: "no-store" }).then((r) => r.json()),
          fetch("/api/health", { cache: "no-store" }).then((r) => r.json()),
        ]);
        if (!alive) return;
        if (typeof c.blockNumber === "number") setBlock(c.blockNumber);
        if (Array.isArray(h.services)) {
          setHealth({ healthy: h.services.filter((s: { ok: boolean }) => s.ok).length, total: h.services.length });
        }
      } catch {
        /* transient; keep last known */
      }
    };
    tick();
    const id = setInterval(tick, 4000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  const allUp = health && health.healthy === health.total;

  return (
    <header className="sticky top-0 z-10 flex h-14 items-center justify-between border-b border-edge bg-canvas/80 px-6 backdrop-blur">
      <div className="text-sm text-muted">
        Custody &amp; settlement operations
      </div>
      <div className="flex items-center gap-5 text-xs">
        <div className="flex items-center gap-2">
          <Box size={14} className="text-info" />
          <span className="text-faint">block</span>
          <span className="font-mono text-ink">{block ?? "—"}</span>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={clsxDot(allUp)}
          />
          <Activity size={14} className={allUp ? "text-accent" : "text-warn"} />
          <span className="font-mono text-ink">
            {health ? `${health.healthy}/${health.total}` : "—"}
          </span>
          <span className="text-faint">services</span>
        </div>
      </div>
    </header>
  );
}

function clsxDot(allUp: boolean | null | undefined) {
  return [
    "h-2 w-2 rounded-full",
    allUp ? "bg-accent animate-pulseDot" : "bg-warn animate-pulseDot",
  ].join(" ");
}
