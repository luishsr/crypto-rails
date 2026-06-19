import { Kafka, type Consumer, type Producer } from "kafkajs";
import { Redis } from "ioredis";

import { WithdrawalSaga } from "./core/withdrawalSaga.js";
import { DepositSaga } from "./core/depositSaga.js";
import { StaticTierPolicy } from "./core/tierPolicy.js";
import { DeterministicAccountResolver } from "./core/accountResolver.js";
import { RedisSagaStore } from "./io/sagaStore.js";
import { RedisPendingCreditStore } from "./io/pendingCreditStore.js";
import { ConnectLedgerClient, ConnectSigningClient } from "./grpc/connectClient.js";
import { HttpGasOracleClient } from "./io/gasOracle.js";
import { HttpBroadcaster } from "./io/broadcaster.js";
import { DefaultTxBuilder } from "./io/txBuilder.js";
import { EvmTxBuilder } from "./io/evmTxBuilder.js";
import { EventPublisher } from "./io/publisher.js";
import { OrchestratorConsumer } from "./io/consumer.js";
import { systemClock } from "./core/clock.js";
import { makeLogger } from "./io/logger.js";

// Re-export the testable core + ports from the package root, so tests and other
// services can import them without reaching into deep paths.
export * from "./core/money.js";
export * from "./core/sagaState.js";
export * from "./core/withdrawalPlan.js";
export * from "./core/withdrawalSaga.js";
export * from "./core/depositSaga.js";
export * from "./core/batcher.js";
export * from "./core/idempotency.js";
export * from "./core/tierPolicy.js";
export * from "./core/txBuilder.js";
export * from "./core/accountResolver.js";
export * from "./core/clock.js";
export * from "./grpc/ledger.js";
export * from "./grpc/signing.js";
export * from "./grpc/errors.js";
export * from "./io/sagaStore.js";
export * from "./io/pendingCreditStore.js";
export * from "./io/publisher.js";
export * from "./io/gasOracle.js";
export * from "./io/broadcaster.js";
export * from "./io/evmTxBuilder.js";
export * from "./io/logger.js";

const log = makeLogger("crypto-orchestrator");

async function main(): Promise<void> {
  const kafkaBrokers = (process.env.KAFKA_BROKERS ?? "localhost:9092").split(",");
  const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
  const ledgerUrl = process.env.LEDGER_URL ?? "http://ledger-core:50051";
  const signingUrl = process.env.SIGNING_URL ?? "http://signing-service:50052";
  const gasOracleUrl = process.env.GAS_ORACLE_URL ?? "http://gas-oracle:8082";
  const gatewayUrl = process.env.NODE_GATEWAY_URL ?? "http://node-gateway:8081";

  const redis = new Redis(redisUrl);
  const kafka = new Kafka({ clientId: `crypto-orchestrator-${process.pid}`, brokers: kafkaBrokers });

  // Idempotent producer: the broker dedupes producer retries so an emit is
  // exactly-once *to the log*, complementing our deterministic idempotency keys.
  const producer: Producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
  // One consumer group so partitions (keyed by userId) are balanced across replicas
  // while a single user's saga always lands on one consumer — preserving order.
  const consumer: Consumer = kafka.consumer({ groupId: "crypto-orchestrator" });
  await Promise.all([producer.connect(), consumer.connect()]);

  // Tier thresholds are policy data (per asset, minor units). Risk tunes these.
  const tierPolicy = new StaticTierPolicy({
    ETH: { warmAtOrAbove: "1000000000000000000" /* 1 ETH */, coldAtOrAbove: "25000000000000000000" /* 25 ETH */ },
    BTC: { warmAtOrAbove: "50000000" /* 0.5 BTC */, coldAtOrAbove: "1000000000" /* 10 BTC */ },
  });

  const withdrawal = new WithdrawalSaga({
    ledger: new ConnectLedgerClient(ledgerUrl),
    signing: new ConnectSigningClient(signingUrl),
    gas: new HttpGasOracleClient(gasOracleUrl),
    broadcaster: new HttpBroadcaster(gatewayUrl),
    // EVM withdrawals are built & broadcast for real (viem EIP-1559 + recoverable
    // sighash); non-EVM chains fall back to the deterministic reference builder.
    txBuilder: new EvmTxBuilder(
      {
        ethereum: {
          chainId: Number(process.env.EVM_CHAIN_ID_ETHEREUM ?? 31337),
          rpcUrl: process.env.RPC_URL_ETHEREUM ?? `${gatewayUrl}/rpc/ethereum`,
          hotAddress:
            process.env.HOT_ADDRESS_ETHEREUM ?? "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
        },
      },
      new DefaultTxBuilder({
        ethereum: process.env.HOT_ADDRESS_ETHEREUM ?? "0xHOT",
        bitcoin: process.env.HOT_ADDRESS_BITCOIN ?? "bc1qHOT",
      }),
    ),
    resolver: new DeterministicAccountResolver(),
    store: new RedisSagaStore(redis),
    emitter: new EventPublisher(producer, `crypto-orchestrator@${process.pid}`),
    tierPolicy,
    log,
    clock: systemClock,
  });

  const deposit = new DepositSaga(
    new ConnectLedgerClient(ledgerUrl),
    new DeterministicAccountResolver(),
    new RedisPendingCreditStore(redis),
    log,
  );

  const ingress = new OrchestratorConsumer(consumer, withdrawal, deposit, log);
  await ingress.start();
  log.info("crypto-orchestrator running", { brokers: kafkaBrokers });

  const shutdown = async (): Promise<void> => {
    await consumer.disconnect();
    await producer.disconnect();
    await redis.quit();
    log.info("shutdown complete");
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

// Side-effect-free import for tests.
if (process.env.NODE_ENV !== "test") {
  void main();
}
