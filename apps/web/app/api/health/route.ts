import { NextResponse } from "next/server";
import { serviceHealth } from "@/lib/services";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const services = await serviceHealth();
  return NextResponse.json({ services });
}
