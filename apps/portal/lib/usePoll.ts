"use client";

import { useEffect, useState, useCallback } from "react";

export function usePoll<T>(url: string, intervalMs = 3000): { data: T | null; refresh: () => Promise<void>; loading: boolean } {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const r = await fetch(url, { cache: "no-store" });
      if (r.ok) setData((await r.json()) as T);
    } catch { /* keep last */ } finally { setLoading(false); }
  }, [url]);

  useEffect(() => {
    let alive = true;
    const tick = async () => { if (alive) await refresh(); };
    tick();
    const id = setInterval(tick, intervalMs);
    return () => { alive = false; clearInterval(id); };
  }, [refresh, intervalMs]);

  return { data, refresh, loading };
}
