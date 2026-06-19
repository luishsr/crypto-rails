import { NextResponse } from "next/server";
import { gatewayHealth, gasEstimate } from "@/lib/services";
import { blockNumber } from "@/lib/chain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const [gateway, gas, block] = await Promise.allSettled([gatewayHealth(), gasEstimate(), blockNumber()]);
  return NextResponse.json({
    gateway: gateway.status === "fulfilled" ? gateway.value : null,
    gas: gas.status === "fulfilled" ? gas.value : null,
    blockNumber: block.status === "fulfilled" ? block.value : null,
  });
}
