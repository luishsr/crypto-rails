import { NextResponse } from "next/server";
import { ulid } from "ulid";
import { sessionUser } from "@/lib/session";
import { getCustomer, activity } from "@/lib/store";
import { sendDeposit } from "@/lib/chain";
import { toUnits } from "@/lib/money";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const uid = sessionUser();
  if (!uid) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const customer = await getCustomer(uid);
  if (!customer) return NextResponse.json({ error: "unknown" }, { status: 404 });
  const { amount } = (await req.json().catch(() => ({}))) as { amount?: string };
  const amt = (amount ?? "1").toString();

  try {
    const txHash = await sendDeposit(customer.address, amt);
    await activity.add(uid, { id: ulid(), ts: new Date().toISOString(), kind: "deposit", title: "Deposit received", detail: "on-chain · crediting…", amountUnits: toUnits(amt) });
    return NextResponse.json({ txHash, amount: amt });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
