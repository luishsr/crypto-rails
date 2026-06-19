import { config, ASSET } from "./config";

export async function deriveAddress(userId: string): Promise<{ address: string; derivationPath: string }> {
  const res = await fetch(`${config.walletUrl}/v1/derive`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId, chain: "ethereum", asset: ASSET }), cache: "no-store",
  });
  if (!res.ok) throw new Error(`wallet derive -> ${res.status}`);
  return (await res.json()) as { address: string; derivationPath: string };
}
