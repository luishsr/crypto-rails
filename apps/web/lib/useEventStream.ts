"use client";

import { useEffect, useRef, useState } from "react";
import type { FeedEvent } from "./types";

/**
 * Subscribe to the live platform event feed (SSE from /api/events/stream).
 * Keeps a rolling buffer of the most recent events and a connection flag.
 * The browser's EventSource auto-reconnects, so the feed is resilient.
 */
export function useEventStream(limit = 200): { events: FeedEvent[]; connected: boolean } {
  const [events, setEvents] = useState<FeedEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const seen = useRef<Set<string>>(new Set());

  useEffect(() => {
    const es = new EventSource("/api/events/stream");
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = (e) => {
      try {
        const evt = JSON.parse(e.data) as FeedEvent;
        if (!evt.eventType || evt.topic === "_error") return;
        const key = evt.eventId || `${evt.topic}:${e.data.length}:${Math.random()}`;
        if (seen.current.has(key)) return;
        seen.current.add(key);
        setEvents((prev) => [evt, ...prev].slice(0, limit));
      } catch { /* ignore */ }
    };
    return () => es.close();
  }, [limit]);

  return { events, connected };
}
