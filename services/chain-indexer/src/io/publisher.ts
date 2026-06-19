import { ulid } from "ulid";
import type { Producer } from "kafkajs";
import {
  TOPICS,
  DepositDetected,
  DepositConfirmed,
  ReorgDetected,
  WithdrawalConfirmed,
  WithdrawalFailed,
  type Envelope,
} from "@crypto-rails/events";
import type { z } from "zod";

/**
 * The only place this service writes to Kafka. Responsibilities:
 *  - stamp the shared envelope (ulid id, timestamps, producer, trace);
 *  - set partitionKey explicitly so per-key ordering holds (overview.md #4):
 *    deposits key by userId (a user's saga is serial), block/reorg facts key by
 *    chain (per-chain order is what reorg rollback depends on);
 *  - validate the full event against the registry schema BEFORE publish, so a
 *    malformed payload fails here (in our process) rather than poisoning a
 *    consumer. Producers validate, consumers re-validate — defence in depth.
 *
 * The Kafka key is the partitionKey: Redpanda/Kafka hash-partition on the
 * message key, which is how "same key -> same partition -> ordered" is realised.
 */
export class EventPublisher {
  constructor(
    private readonly producer: Producer,
    private readonly producerId: string, // service name + instance, for forensics
  ) {}

  private envelope(args: {
    eventType: string;
    idempotencyKey: string;
    partitionKey: string;
    traceId: string;
    occurredAt: string;
  }): Envelope {
    const now = new Date().toISOString();
    return {
      eventId: ulid(),
      eventType: args.eventType,
      schemaVersion: 1,
      occurredAt: args.occurredAt,
      producedAt: now,
      producer: this.producerId,
      traceId: args.traceId,
      idempotencyKey: args.idempotencyKey,
      partitionKey: args.partitionKey,
    };
  }

  private async send(topic: string, partitionKey: string, value: unknown): Promise<void> {
    await this.producer.send({
      topic,
      messages: [{ key: partitionKey, value: JSON.stringify(value) }],
    });
  }

  async depositDetected(
    payload: z.infer<typeof DepositDetected>["payload"],
    meta: { idempotencyKey: string; traceId: string; occurredAt: string },
  ): Promise<void> {
    const evt = {
      ...this.envelope({
        eventType: TOPICS.CHAIN_DEPOSIT_DETECTED.name,
        partitionKey: payload.userId, // keyedBy userId
        ...meta,
      }),
      eventType: TOPICS.CHAIN_DEPOSIT_DETECTED.name as "chain.deposit.detected",
      payload,
    };
    DepositDetected.parse(evt); // throws on contract violation
    await this.send(TOPICS.CHAIN_DEPOSIT_DETECTED.name, payload.userId, evt);
  }

  async depositConfirmed(
    payload: z.infer<typeof DepositConfirmed>["payload"],
    meta: { idempotencyKey: string; traceId: string; occurredAt: string },
  ): Promise<void> {
    const evt = {
      ...this.envelope({
        eventType: TOPICS.CHAIN_DEPOSIT_CONFIRMED.name,
        partitionKey: payload.userId,
        ...meta,
      }),
      eventType: TOPICS.CHAIN_DEPOSIT_CONFIRMED.name as "chain.deposit.confirmed",
      payload,
    };
    DepositConfirmed.parse(evt);
    await this.send(TOPICS.CHAIN_DEPOSIT_CONFIRMED.name, payload.userId, evt);
  }

  async reorgDetected(
    payload: z.infer<typeof ReorgDetected>["payload"],
    meta: { idempotencyKey: string; traceId: string; occurredAt: string },
  ): Promise<void> {
    const evt = {
      ...this.envelope({
        eventType: TOPICS.CHAIN_REORG_DETECTED.name,
        partitionKey: payload.chain, // keyedBy chain
        ...meta,
      }),
      eventType: TOPICS.CHAIN_REORG_DETECTED.name as "chain.reorg.detected",
      payload,
    };
    ReorgDetected.parse(evt);
    await this.send(TOPICS.CHAIN_REORG_DETECTED.name, payload.chain, evt);
  }

  async withdrawalConfirmed(
    payload: z.infer<typeof WithdrawalConfirmed>["payload"],
    meta: { idempotencyKey: string; traceId: string; occurredAt: string },
  ): Promise<void> {
    const evt = {
      ...this.envelope({
        eventType: TOPICS.WITHDRAWAL_CONFIRMED.name,
        partitionKey: payload.userId,
        ...meta,
      }),
      eventType: TOPICS.WITHDRAWAL_CONFIRMED.name as "withdrawal.confirmed",
      payload,
    };
    WithdrawalConfirmed.parse(evt);
    await this.send(TOPICS.WITHDRAWAL_CONFIRMED.name, payload.userId, evt);
  }

  async withdrawalFailed(
    payload: z.infer<typeof WithdrawalFailed>["payload"],
    meta: { idempotencyKey: string; traceId: string; occurredAt: string },
  ): Promise<void> {
    const evt = {
      ...this.envelope({
        eventType: TOPICS.WITHDRAWAL_FAILED.name,
        partitionKey: payload.userId,
        ...meta,
      }),
      eventType: TOPICS.WITHDRAWAL_FAILED.name as "withdrawal.failed",
      payload,
    };
    WithdrawalFailed.parse(evt);
    await this.send(TOPICS.WITHDRAWAL_FAILED.name, payload.userId, evt);
  }
}
