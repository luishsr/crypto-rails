import { NextResponse } from "next/server";
import { sessionUser } from "@/lib/session";
import { activity } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const uid = sessionUser();
  if (!uid) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  return NextResponse.json({ activity: await activity.list(uid, 50) });
}
