import { Kafka, type Producer, logLevel } from "kafkajs";
import { config } from "./config";

const g = globalThis as unknown as { __crKafka?: Kafka; __crProducer?: Producer };

function kafka(): Kafka {
  return (g.__crKafka ??= new Kafka({
    clientId: "crypto-rails-console",
    brokers: config.kafkaBrokers,
    logLevel: logLevel.NOTHING,
  }));
}

/** A shared idempotent producer, connected lazily. */
export async function producer(): Promise<Producer> {
  if (!g.__crProducer) {
    const p = kafka().producer();
    await p.connect();
    g.__crProducer = p;
  }
  return g.__crProducer;
}

/** Topics the live event feed subscribes to (the platform's value-bearing facts). */
export const FEED_TOPICS = [
  "chain.deposit.detected",
  "chain.deposit.confirmed",
  "chain.reorg.detected",
  "withdrawal.requested",
  "withdrawal.signed",
  "withdrawal.broadcast",
  "withdrawal.confirmed",
  "withdrawal.failed",
  "signing.approval.granted",
  "ledger.posting.recorded",
];

/**
 * Create a fresh consumer for one SSE connection. A unique group id per
 * connection means every browser tab is an independent observer that receives
 * all events published from the moment it connects (no offset sharing).
 */
export function feedConsumer(groupId: string) {
  // allowAutoTopicCreation so the feed can subscribe to topics that exist in the
  // registry but have not been produced to yet (e.g. withdrawal.signed) — the
  // broker creates them empty rather than failing the whole subscription.
  return kafka().consumer({ groupId, allowAutoTopicCreation: true });
}
