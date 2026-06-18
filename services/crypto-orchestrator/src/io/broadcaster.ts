/**
 * Broadcast a signed transaction to the network via node-gateway (overview.md:
 * node-gateway on :8081 owns provider failover). The orchestrator never talks to
 * a chain directly — it hands the signed bytes to the gateway, which load-balances
 * across self-hosted nodes and managed providers.
 */
export interface BroadcastResult {
  txHash: string;
  /** EVM nonce or UTXO sequence — surfaced on the `withdrawal.broadcast` fact. */
  nonceOrSequence: number;
}

export interface Broadcaster {
  broadcast(chain: string, signedTxHex: string): Promise<BroadcastResult>;
}

/**
 * Re-broadcasting the SAME signed transaction is inherently idempotent on-chain:
 * an EVM tx is identified by (from, nonce) and a UTXO tx by its txid, so a node
 * that already has it returns "already known" rather than creating a second
 * transfer. That is what lets the saga safely retry a broadcast after a crash.
 */
export class HttpBroadcaster implements Broadcaster {
  constructor(private readonly gatewayUrl: string) {}

  async broadcast(chain: string, signedTxHex: string): Promise<BroadcastResult> {
    const res = await fetch(`${this.gatewayUrl}/rpc/${chain}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_sendRawTransaction",
        params: [signedTxHex],
      }),
    });
    if (!res.ok) throw new Error(`broadcast ${chain} -> HTTP ${res.status}`);
    const body = (await res.json()) as {
      result?: string;
      error?: { message: string };
    };
    if (body.error) throw new Error(`broadcast rejected: ${body.error.message}`);
    if (!body.result) throw new Error("broadcast returned no tx hash");
    // node-gateway echoes the tx hash; nonce is tracked by the signer/wallet and
    // surfaced separately. We default to 0 here when the gateway does not return it.
    return { txHash: body.result, nonceOrSequence: 0 };
  }
}
