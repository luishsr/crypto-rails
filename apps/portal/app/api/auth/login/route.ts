import { NextResponse } from "next/server";
import { provisionUser } from "@/lib/ledger";
import { deriveAddress } from "@/lib/wallet";
import { getCustomer, saveCustomer } from "@/lib/store";
import { setSessionCookie } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const { name } = (await req.json().catch(() => ({}))) as { name?: string };
  const display = (name ?? "").trim();
  if (!display) return NextResponse.json({ error: "Please enter your name" }, { status: 400 });
  const userId = display.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 24) || `user_${Date.now().toString(36)}`;

  try {
    let customer = await getCustomer(userId);
    if (!customer) {
      const { accountId } = await provisionUser(userId);
      const { address, derivationPath } = await deriveAddress(userId);
      customer = { userId, displayName: display, accountId, address, derivationPath, createdAt: new Date().toISOString() };
      await saveCustomer(customer);
    }
    const res = NextResponse.json({ customer });
    setSessionCookie(res, userId);
    return res;
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
