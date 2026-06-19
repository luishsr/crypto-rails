import { NextResponse } from "next/server";
import { ulid } from "ulid";
import { getUser } from "@/lib/registry";
import { producer } from "@/lib/kafka";
import { toUnits } from "@/lib/money";
import { ASSET, SCALE } from "@/lib/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Request a withdrawal by publishing `withdrawal.requested` to the backbone —
 * exactly what the banking API does after validating the request. The
 * orchestrator picks it up and runs the saga (reserve → sign → broadcast →
 * commit); the console follows progress via the live event feed.
 */
export async function POST(req: Request) {
  const { userId, amount, toAddress } = (await req.json().catch(() => ({}))) as {
    userId?: string; amount?: string; toAddress?: string;
  };
  const user = userId ? getUser(userId) : undefined;
  if (!user) return NextResponse.json({ error: "unknown user" }, { status: 404 });
  if (!amount || Number(amount) <= 0) return NextResponse.json({ error: "amount required" }, { status: 400 });
  if (!toAddress || !/^0x[0-9a-fA-F]{40}$/.test(toAddress)) {
    return NextResponse.json({ error: "valid 0x destination required" }, { status: 400 });
  }

  const withdrawalId = `wd_${ulid().slice(-10).toLowerCase()}`;
  const now = new Date().toISOString();
  const evt = {
    eventId: ulid(), eventType: "withdrawal.requested", schemaVersion: 1,
    occurredAt: now, producedAt: now, producer: "console", traceId: ulid(),
    idempotencyKey: withdrawalId, partitionKey: user.userId,
    payload: {
      withdrawalId, userId: user.userId, chain: "ethereum", asset: ASSET, toAddress,
      amount: { asset: ASSET, units: toUnits(amount, SCALE), scale: SCALE },
      maxNetworkFee: { asset: ASSET, units: toUnits("0.01", SCALE), scale: SCALE },
    },
  };

  try {
    const p = await producer();
    await p.send({ topic: "withdrawal.requested", messages: [{ key: user.userId, value: JSON.stringify(evt) }] });
    return NextResponse.json({ withdrawalId, traceId: evt.traceId });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
