"use client";

import { useEffect, useState, useCallback } from "react";

/** Poll a BFF endpoint on an interval; returns the latest JSON and a manual refresh. */
export function usePoll<T>(url: string, intervalMs = 4000): { data: T | null; refresh: () => void } {
  const [data, setData] = useState<T | null>(null);

  const refresh = useCallback(async () => {
    try {
      const r = await fetch(url, { cache: "no-store" });
      if (r.ok) setData((await r.json()) as T);
    } catch { /* keep last */ }
  }, [url]);

  useEffect(() => {
    let alive = true;
    const tick = async () => { if (alive) await refresh(); };
    tick();
    const id = setInterval(tick, intervalMs);
    return () => { alive = false; clearInterval(id); };
  }, [refresh, intervalMs]);

  return { data, refresh };
}
