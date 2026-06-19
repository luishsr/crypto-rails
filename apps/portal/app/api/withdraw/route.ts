import { NextResponse } from "next/server";
import { ulid } from "ulid";
import { sessionUser } from "@/lib/session";
import { getCustomer, activity } from "@/lib/store";
import { getBalance } from "@/lib/ledger";
import { producer } from "@/lib/kafka";
import { toUnits } from "@/lib/money";
import { ASSET, SCALE, userAccount } from "@/lib/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const uid = sessionUser();
  if (!uid) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const customer = await getCustomer(uid);
  if (!customer) return NextResponse.json({ error: "unknown" }, { status: 404 });

  const { amount, toAddress } = (await req.json().catch(() => ({}))) as { amount?: string; toAddress?: string };
  if (!amount || Number(amount) <= 0) return NextResponse.json({ error: "Enter an amount" }, { status: 400 });
  if (!toAddress || !/^0x[0-9a-fA-F]{40}$/.test(toAddress)) return NextResponse.json({ error: "Enter a valid 0x address" }, { status: 400 });

  const units = toUnits(amount, SCALE);
  const bal = await getBalance(userAccount(uid));
  if (BigInt(bal.available.units) < BigInt(units)) return NextResponse.json({ error: "Insufficient balance" }, { status: 400 });

  const withdrawalId = `wd_${ulid().slice(-10).toLowerCase()}`;
  const now = new Date().toISOString();
  const evt = {
    eventId: ulid(), eventType: "withdrawal.requested", schemaVersion: 1,
    occurredAt: now, producedAt: now, producer: "portal", traceId: ulid(),
    idempotencyKey: withdrawalId, partitionKey: uid,
    payload: {
      withdrawalId, userId: uid, chain: "ethereum", asset: ASSET, toAddress,
      amount: { asset: ASSET, units, scale: SCALE },
      maxNetworkFee: { asset: ASSET, units: toUnits("0.01", SCALE), scale: SCALE },
    },
  };
  try {
    const p = await producer();
    await p.send({ topic: "withdrawal.requested", messages: [{ key: uid, value: JSON.stringify(evt) }] });
    await activity.add(uid, { id: ulid(), ts: now, kind: "withdraw", title: "Withdrawal", detail: `to ${toAddress.slice(0, 10)}…`, amountUnits: "-" + units });
    return NextResponse.json({ withdrawalId });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
