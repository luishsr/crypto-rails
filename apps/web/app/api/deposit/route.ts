import { NextResponse } from "next/server";
import { getUser } from "@/lib/registry";
import { sendDeposit } from "@/lib/chain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Simulate an inbound on-chain deposit by sending ETH from the devnet faucet to
 * the user's deposit address. The chain-indexer will detect it and the
 * orchestrator will credit the ledger — exactly as a real deposit would flow.
 */
export async function POST(req: Request) {
  const { userId, amount } = (await req.json().catch(() => ({}))) as { userId?: string; amount?: string };
  const user = userId ? getUser(userId) : undefined;
  if (!user) return NextResponse.json({ error: "unknown user" }, { status: 404 });
  const amt = (amount ?? "1").toString();

  try {
    const txHash = await sendDeposit(user.address, amt);
    return NextResponse.json({ txHash, address: user.address, amount: amt });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
