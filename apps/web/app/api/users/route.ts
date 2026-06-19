import { NextResponse } from "next/server";
import { provisionUser, deriveAddress, getBalance } from "@/lib/services";
import { addUser, listUsers } from "@/lib/registry";
import { ASSET } from "@/lib/config";
import type { Balance } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const rows = listUsers();
  const withBalances = await Promise.all(
    rows.map(async (u) => {
      let balance: Balance | null = null;
      try { balance = await getBalance(u.accountId); } catch { /* ledger transient */ }
      return { ...u, balance };
    }),
  );
  return NextResponse.json({ users: withBalances });
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { userId?: string };
  const userId = (body.userId?.trim() || `user_${Math.random().toString(36).slice(2, 8)}`).replace(/[^a-zA-Z0-9_-]/g, "");

  try {
    const { accountId } = await provisionUser(userId);
    const { address, derivationPath } = await deriveAddress(userId);
    const row = { userId, asset: ASSET, accountId, address, derivationPath, createdAt: new Date().toISOString() };
    addUser(row);
    return NextResponse.json({ user: row });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
