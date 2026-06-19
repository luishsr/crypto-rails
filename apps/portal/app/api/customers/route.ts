import { NextResponse } from "next/server";
import { sessionUser } from "@/lib/session";
import { listCustomers } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const uid = sessionUser();
  const all = await listCustomers();
  const others = all.filter((c) => c.userId !== uid).map((c) => ({ userId: c.userId, displayName: c.displayName }));
  return NextResponse.json({ customers: others });
}
