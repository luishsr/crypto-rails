"use client";

import { Card, CardHead, Badge, Dot, Mono, Empty, PageHeader, Stat } from "@/components/ui";
import { usePoll } from "@/lib/usePoll";
import { formatUnits } from "@/lib/money";

type Endpoint = { id: string; tier: number; breaker: string; quarantined: boolean; head: number; latencyMs: number; errorRate: number; usable: boolean };
type Net = {
  blockNumber: number | null;
  gas: { baseFeePerGas: string; slow: Fee; normal: Fee; fast: Fee } | null;
  gateway: { status: string; chains: { chain: string; healthy: boolean; endpoints: Endpoint[] }[] } | null;
};
type Fee = { maxFeePerGas: string; maxPriorityFeePerGas: string };

const gwei = (wei?: string) => (wei ? `${formatUnits(wei, 9, 3)} gwei` : "—");

export default function Network() {
  const { data } = usePoll<Net>("/api/network", 4000);

  return (
    <div className="space-y-5">
      <PageHeader title="Network" subtitle="RPC provider health (self-hosted + managed failover) and the EIP-1559 fee market." />

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Stat label="Head block" value={data?.blockNumber ?? "—"} tone="info" />
        <Stat label="Base fee" value={gwei(data?.gas?.baseFeePerGas)} hint="latest block" />
        <Stat label="Priority (normal)" value={gwei(data?.gas?.normal?.maxPriorityFeePerGas)} tone="warn" />
        <Stat label="Max fee (fast)" value={gwei(data?.gas?.fast?.maxFeePerGas)} tone="accent" />
      </div>

      {(data?.gateway?.chains ?? []).map((c) => (
        <Card key={c.chain}>
          <CardHead
            title={<span className="capitalize">{c.chain} provider pool</span>}
            sub="self-hosted (tier 0) ahead of managed providers (tier 1); the gateway routes to the healthiest and fails over"
            right={<Badge tone={c.healthy ? "accent" : "danger"}><Dot tone={c.healthy ? "accent" : "danger"} pulse={c.healthy} /> {c.healthy ? "healthy" : "degraded"}</Badge>}
          />
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-[11px] uppercase tracking-wider text-faint">
                <tr className="border-b border-edge">
                  <th className="px-5 py-2.5 font-medium">Endpoint</th>
                  <th className="px-5 py-2.5 font-medium">Tier</th>
                  <th className="px-5 py-2.5 font-medium">Breaker</th>
                  <th className="px-5 py-2.5 text-right font-medium">Head</th>
                  <th className="px-5 py-2.5 text-right font-medium">Latency</th>
                  <th className="px-5 py-2.5 text-right font-medium">Err rate</th>
                  <th className="px-5 py-2.5 text-right font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {c.endpoints.map((e) => (
                  <tr key={e.id} className="border-b border-edge/50 last:border-0">
                    <td className="px-5 py-2.5"><Mono>{e.id}</Mono></td>
                    <td className="px-5 py-2.5"><Badge tone={e.tier === 0 ? "info" : "muted"}>{e.tier === 0 ? "self-hosted" : "managed"}</Badge></td>
                    <td className="px-5 py-2.5">
                      <Badge tone={e.breaker === "closed" ? "accent" : e.breaker === "half-open" ? "warn" : "danger"}>{e.breaker}</Badge>
                    </td>
                    <td className="px-5 py-2.5 text-right font-mono tabular-nums">{e.head || "—"}</td>
                    <td className="px-5 py-2.5 text-right font-mono tabular-nums">{Math.round(e.latencyMs)}ms</td>
                    <td className="px-5 py-2.5 text-right font-mono tabular-nums">{(e.errorRate * 100).toFixed(0)}%</td>
                    <td className="px-5 py-2.5 text-right">
                      {e.quarantined ? <Badge tone="danger">quarantined</Badge> : e.usable ? <Badge tone="accent">usable</Badge> : <Badge tone="muted">idle</Badge>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ))}

      {!data?.gateway && <Card><Empty>node-gateway unreachable from the console.</Empty></Card>}
    </div>
  );
}
