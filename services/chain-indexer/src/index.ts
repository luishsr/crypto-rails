import { Kafka, type Producer, type Consumer } from "kafkajs";
import { Redis } from "ioredis";
import { createPublicClient, http, type PublicClient } from "viem";
import { TOPICS, WithdrawalBroadcast } from "@crypto-rails/events";
import { chainConfig } from "./core/finality.js";
import { ChainIndexer } from "./core/indexer.js";
import { EvmAdapter, type TokenSpec } from "./adapters/evm.js";
import { UtxoAdapter, type JsonRpcClient } from "./adapters/utxo.js";
import type { ChainAdapter } from "./core/types.js";
import { CursorStore } from "./io/cursor.js";
import { CachingWalletResolver, HttpWalletService } from "./io/walletResolver.js";
import { EventPublisher } from "./io/publisher.js";
import { WithdrawalConfirmer } from "./io/withdrawalConfirmer.js";
import { PendingDepositStore } from "./io/pendingDeposits.js";
import { makeLogger } from "./io/logger.js";

// Re-export the testable core so consumers/tests can import from the package root.
export * from "./core/types.js";
export * from "./core/reorg.js";
export * from "./core/confirmations.js";
export * from "./core/idempotency.js";
export * from "./core/withdrawals.js";
export * from "./core/finality.js";

const log = makeLogger("chain-indexer");

/** A fetch-based Bitcoin-Core JSON-RPC client. Points at node-gateway in prod. */
function utxoRpc(baseUrl: string): JsonRpcClient {
  return {
    async call<T>(method: string, params: unknown[]): Promise<T> {
      const res = await fetch(baseUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "1.0", id: method, method, params }),
      });
      if (!res.ok) throw new Error(`${method} -> HTTP ${res.status}`);
      const body = (await res.json()) as { result: T; error: { message: string } | null };
      if (body.error) throw new Error(`${method} -> ${body.error.message}`);
      return body.result;
    },
  };
}

// node-gateway (:8081) is the RPC endpoint for every chain — it owns failover.
// Its per-chain JSON-RPC route is /rpc/<chain>; RPC_URL_<CHAIN> overrides it
// (e.g. to point straight at a node in local dev).
function rpcUrlFor(chain: string): string {
  return process.env[`RPC_URL_${chain.toUpperCase()}`] ?? `http://node-gateway:8081/rpc/${chain}`;
}

function buildAdapter(chain: string): ChainAdapter {
  const cfg = chainConfig(chain);
  const rpcUrl = rpcUrlFor(chain);

  if (cfg.family === "evm") {
    const client = createPublicClient({ transport: http(rpcUrl) });
    // Whitelisted tokens would be loaded from config/Wallet service; empty here.
    const tokens = new Map<string, TokenSpec>();
    return new EvmAdapter(chain, client, cfg.nativeAsset, cfg.nativeScale, tokens);
  }
  return new UtxoAdapter(chain, utxoRpc(rpcUrl), cfg.nativeAsset, cfg.nativeScale);
}

async function main(): Promise<void> {
  const chains = (process.env.CHAINS ?? "ethereum,bitcoin").split(",").map((c) => c.trim());
  const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
  const kafkaBrokers = (process.env.KAFKA_BROKERS ?? "localhost:9092").split(",");
  const walletUrl = process.env.WALLET_URL ?? "http://wallet:50054";
  const pollMs = Number(process.env.POLL_INTERVAL_MS ?? 3000);

  const redis = new Redis(redisUrl);
  const kafka = new Kafka({ clientId: `chain-indexer-${process.pid}`, brokers: kafkaBrokers });
  const producer: Producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
  await producer.connect();

  const publisher = new EventPublisher(producer, `chain-indexer@${process.pid}`);
  const resolver = new CachingWalletResolver(new HttpWalletService(walletUrl), redis);

  // Withdrawal-confirmation watchers (one per EVM chain). They consume
  // `withdrawal.broadcast` and emit `withdrawal.confirmed` at finality so the
  // orchestrator can commit the ledger reservation (Flow 2 success path).
  const confirmers = new Map<string, WithdrawalConfirmer>();
  for (const chain of chains) {
    const cfg = chainConfig(chain);
    if (cfg.family !== "evm") continue;
    const client = createPublicClient({ transport: http(rpcUrlFor(chain)) }) as PublicClient;
    confirmers.set(chain, new WithdrawalConfirmer(client, cfg.requiredConfirmations, publisher, log));
  }

  if (confirmers.size > 0) {
    const consumer: Consumer = kafka.consumer({ groupId: "chain-indexer-withdrawals" });
    await consumer.connect();
    await consumer.subscribe({ topic: TOPICS.WITHDRAWAL_BROADCAST.name, fromBeginning: false });
    await consumer.run({
      eachMessage: async ({ message }) => {
        if (!message.value) return;
        const evt = WithdrawalBroadcast.parse(JSON.parse(message.value.toString()));
        const p = evt.payload;
        confirmers.get(p.chain)?.track({
          withdrawalId: p.withdrawalId,
          userId: p.userId,
          chain: p.chain,
          asset: p.asset,
          scale: p.amount.scale,
          toAddress: p.toAddress,
          amount: p.amount,
          txHash: p.txHash,
        });
      },
    });
  }

  const indexers = await Promise.all(
    chains.map(async (chain) => {
      const cfg = chainConfig(chain);
      const idx = new ChainIndexer(
        cfg,
        buildAdapter(chain),
        new CursorStore(redis, chain, cfg.historyDepth),
        resolver,
        publisher,
        new PendingDepositStore(redis, chain),
        log,
      );
      await idx.init();
      log.info("indexer started", { chain, requiredConfirmations: cfg.requiredConfirmations });
      return { chain, idx };
    }),
  );

  let running = true;
  const shutdown = async (): Promise<void> => {
    running = false;
    await producer.disconnect();
    await redis.quit();
    log.info("shutdown complete");
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());

  // Each chain ticks independently; one chain's lag/reorg never blocks another.
  while (running) {
    await Promise.all(
      indexers.map(async ({ chain, idx }) => {
        try {
          await idx.tick();
          await confirmers.get(chain)?.tick();
        } catch (err) {
          log.error("tick failed", { chain, err: String(err) });
        }
      }),
    );
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

// Only run when executed directly, so importing the package for tests is side-effect free.
if (process.env.NODE_ENV !== "test") {
  void main();
}
