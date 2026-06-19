import { NextResponse } from "next/server";
import { sessionUser } from "@/lib/session";
import { getCustomer } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const uid = sessionUser();
  if (!uid) return NextResponse.json({ customer: null }, { status: 200 });
  const customer = await getCustomer(uid);
  return NextResponse.json({ customer });
}
