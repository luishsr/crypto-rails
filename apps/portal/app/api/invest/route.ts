import { NextResponse } from "next/server";
import { sessionUser } from "@/lib/session";
import { PRODUCTS, getPositions, openPosition } from "@/lib/products";
import { toUnits } from "@/lib/money";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const uid = sessionUser();
  if (!uid) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  return NextResponse.json({ products: PRODUCTS, positions: await getPositions(uid) });
}

export async function POST(req: Request) {
  const uid = sessionUser();
  if (!uid) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const { product, amount } = (await req.json().catch(() => ({}))) as { product?: string; amount?: string };
  if (!product) return NextResponse.json({ error: "Choose a product" }, { status: 400 });
  if (!amount || Number(amount) <= 0) return NextResponse.json({ error: "Enter an amount" }, { status: 400 });
  try {
    const position = await openPosition(uid, product, toUnits(amount));
    return NextResponse.json({ position });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
}
