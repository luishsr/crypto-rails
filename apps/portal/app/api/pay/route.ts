import { NextResponse } from "next/server";
import { sessionUser } from "@/lib/session";
import { getCustomer } from "@/lib/store";
import { payInternal } from "@/lib/products";
import { toUnits } from "@/lib/money";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const uid = sessionUser();
  if (!uid) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const { toUser, amount, note } = (await req.json().catch(() => ({}))) as { toUser?: string; amount?: string; note?: string };
  if (!toUser) return NextResponse.json({ error: "Choose a recipient" }, { status: 400 });
  if (!amount || Number(amount) <= 0) return NextResponse.json({ error: "Enter an amount" }, { status: 400 });
  if (!(await getCustomer(toUser))) return NextResponse.json({ error: "Unknown recipient" }, { status: 404 });

  try {
    await payInternal(uid, toUser, toUnits(amount), note ?? "");
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
}
