import { Kafka, type Producer, logLevel } from "kafkajs";
import { config } from "./config";

const g = globalThis as unknown as { __portalKafka?: Kafka; __portalProducer?: Producer };

export async function producer(): Promise<Producer> {
  if (!g.__portalKafka) g.__portalKafka = new Kafka({ clientId: "crypto-rails-portal", brokers: config.kafkaBrokers, logLevel: logLevel.NOTHING });
  if (!g.__portalProducer) {
    const p = g.__portalKafka.producer();
    await p.connect();
    g.__portalProducer = p;
  }
  return g.__portalProducer;
}
