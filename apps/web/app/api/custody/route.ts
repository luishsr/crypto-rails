import { NextResponse } from "next/server";
import { signingPolicy, signingAudit } from "@/lib/services";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const tiers = ["hot", "warm", "cold"];
  const [policies, audit] = await Promise.all([
    Promise.all(tiers.map(async (t) => {
      try { return { ...(await signingPolicy(t)), tier: t }; }
      catch { return { tier: t, unavailable: true }; }
    })),
    signingAudit().then((a) => a.entries).catch(() => []),
  ]);
  return NextResponse.json({ policies, audit: audit.slice(0, 30) });
}
