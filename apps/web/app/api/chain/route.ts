import { NextResponse } from "next/server";
import { blockNumber } from "@/lib/chain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json({ blockNumber: await blockNumber() });
  } catch {
    return NextResponse.json({ blockNumber: null }, { status: 200 });
  }
}
