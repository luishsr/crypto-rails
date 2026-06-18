import { ulid } from "ulid";
import type { Producer } from "kafkajs";
import {
  TOPICS,
  WithdrawalBroadcast,
  WithdrawalFailed,
  type Envelope,
} from "@crypto-rails/events";
import type { z } from "zod";

export interface EmitMeta {
  idempotencyKey: string;
  traceId: string;
  occurredAt: string;
}

type BroadcastPayload = z.infer<typeof WithdrawalBroadcast>["payload"];
type FailedPayload = z.infer<typeof WithdrawalFailed>["payload"];

/**
 * The narrow set of facts the orchestrator PUBLISHES. The saga depends on this
 * interface (not the concrete Kafka publisher) so tests can assert on emitted
 * facts without a broker. Both events key by `userId` so a user's saga stays
 * serial on its partition (overview.md #4).
 */
export interface WithdrawalEventEmitter {
  withdrawalBroadcast(payload: BroadcastPayload, meta: EmitMeta): Promise<void>;
  withdrawalFailed(payload: FailedPayload, meta: EmitMeta): Promise<void>;
}

/**
 * The only place the orchestrator writes to Kafka. It stamps the shared envelope,
 * sets `partitionKey` explicitly, and VALIDATES the full event against the
 * registry schema before publish — producers validate, consumers re-validate
 * (defence in depth). The Kafka message key IS the partition key, which is how
 * "same key → same partition → ordered" is realised on Redpanda/MSK.
 */
export class EventPublisher implements WithdrawalEventEmitter {
  constructor(
    private readonly producer: Producer,
    private readonly producerId: string,
  ) {}

  private envelope(args: {
    eventType: string;
    partitionKey: string;
    meta: EmitMeta;
  }): Envelope {
    return {
      eventId: ulid(),
      eventType: args.eventType,
      schemaVersion: 1,
      occurredAt: args.meta.occurredAt,
      producedAt: new Date().toISOString(),
      producer: this.producerId,
      traceId: args.meta.traceId,
      idempotencyKey: args.meta.idempotencyKey,
      partitionKey: args.partitionKey,
    };
  }

  private async send(topic: string, key: string, value: unknown): Promise<void> {
    await this.producer.send({ topic, messages: [{ key, value: JSON.stringify(value) }] });
  }

  async withdrawalBroadcast(payload: BroadcastPayload, meta: EmitMeta): Promise<void> {
    const evt = {
      ...this.envelope({ eventType: TOPICS.WITHDRAWAL_BROADCAST.name, partitionKey: payload.userId, meta }),
      eventType: TOPICS.WITHDRAWAL_BROADCAST.name as "withdrawal.broadcast",
      payload,
    };
    WithdrawalBroadcast.parse(evt); // throws on contract violation
    await this.send(TOPICS.WITHDRAWAL_BROADCAST.name, payload.userId, evt);
  }

  async withdrawalFailed(payload: FailedPayload, meta: EmitMeta): Promise<void> {
    const evt = {
      ...this.envelope({ eventType: TOPICS.WITHDRAWAL_FAILED.name, partitionKey: payload.userId, meta }),
      eventType: TOPICS.WITHDRAWAL_FAILED.name as "withdrawal.failed",
      payload,
    };
    WithdrawalFailed.parse(evt);
    await this.send(TOPICS.WITHDRAWAL_FAILED.name, payload.userId, evt);
  }
}
