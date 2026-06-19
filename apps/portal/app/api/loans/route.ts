import { NextResponse } from "next/server";
import { sessionUser } from "@/lib/session";
import { getLoans, applyLoan } from "@/lib/products";
import { toUnits } from "@/lib/money";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// APR by term — shorter terms are cheaper (annualised, basis points).
const APR_BY_TERM: Record<number, number> = { 6: 790, 12: 990, 24: 1190, 36: 1390 };

export async function GET() {
  const uid = sessionUser();
  if (!uid) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  return NextResponse.json({ loans: await getLoans(uid) });
}

export async function POST(req: Request) {
  const uid = sessionUser();
  if (!uid) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const { amount, termMonths } = (await req.json().catch(() => ({}))) as { amount?: string; termMonths?: number };
  if (!amount || Number(amount) <= 0) return NextResponse.json({ error: "Enter a loan amount" }, { status: 400 });
  const term = Number(termMonths ?? 12);
  const aprBps = APR_BY_TERM[term] ?? 990;
  try {
    const loan = await applyLoan(uid, toUnits(amount), aprBps, term);
    return NextResponse.json({ loan });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
}
