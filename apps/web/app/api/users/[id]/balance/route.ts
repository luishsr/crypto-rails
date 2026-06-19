import { NextResponse } from "next/server";
import { getUser } from "@/lib/registry";
import { getBalance } from "@/lib/services";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: { id: string } }) {
  const user = getUser(params.id);
  if (!user) return NextResponse.json({ error: "unknown user" }, { status: 404 });
  try {
    return NextResponse.json({ accountId: user.accountId, balance: await getBalance(user.accountId) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
