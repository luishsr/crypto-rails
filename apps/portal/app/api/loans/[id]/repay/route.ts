import { NextResponse } from "next/server";
import { sessionUser } from "@/lib/session";
import { repayLoan } from "@/lib/products";
import { toUnits } from "@/lib/money";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: { id: string } }) {
  const uid = sessionUser();
  if (!uid) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const { amount } = (await req.json().catch(() => ({}))) as { amount?: string };
  if (!amount || Number(amount) <= 0) return NextResponse.json({ error: "Enter an amount" }, { status: 400 });
  try {
    await repayLoan(uid, params.id, toUnits(amount));
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
}
