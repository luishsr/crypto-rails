import { randomUUID } from "node:crypto";
import { feedConsumer, FEED_TOPICS } from "@/lib/kafka";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Server-Sent Events stream of the live platform event feed. Each connection
 * gets its own consumer group, so a browser tab observes every fact published
 * from the moment it connects. The console renders these as the activity feed
 * and uses them to drive live deposit/withdrawal progress.
 */
export async function GET(req: Request) {
  const consumer = feedConsumer(`console-feed-${randomUUID()}`);
  const enc = new TextEncoder();
  let heartbeat: ReturnType<typeof setInterval>;
  let closed = false;

  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    await consumer.disconnect().catch(() => {});
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (s: string) => { if (!closed) try { controller.enqueue(enc.encode(s)); } catch { /* closed */ } };
      const event = (data: unknown) => write(`data: ${JSON.stringify(data)}\n\n`);

      try {
        await consumer.connect();
        await consumer.subscribe({ topics: FEED_TOPICS, fromBeginning: false });
        await consumer.run({
          eachMessage: async ({ topic, message }) => {
            if (!message.value) return;
            try {
              const e = JSON.parse(message.value.toString());
              event({
                topic,
                eventType: e.eventType,
                eventId: e.eventId,
                traceId: e.traceId,
                occurredAt: e.occurredAt,
                partitionKey: e.partitionKey,
                payload: e.payload,
              });
            } catch { /* skip malformed */ }
          },
        });
        write(`event: ready\ndata: "connected"\n\n`);
        heartbeat = setInterval(() => write(`: ping\n\n`), 15000);
      } catch (err) {
        event({ topic: "_error", eventType: "stream.error", payload: { message: (err as Error).message } });
        await close();
        controller.close();
      }

      req.signal.addEventListener("abort", () => { void close().then(() => { try { controller.close(); } catch {} }); });
    },
    async cancel() { await close(); },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
