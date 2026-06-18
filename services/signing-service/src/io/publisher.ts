import { ulid } from "ulid";
import { SigningApprovalGranted, TOPICS, type Envelope } from "@crypto-rails/events";
import type { KeyTier } from "../grpc/signing.js";
import type { Clock } from "../core/clock.js";

/**
 * Event publisher for the one fact this service emits: `signing.approval.granted`.
 * Produced when a WARM/COLD request reaches operator quorum, so the orchestrator
 * can wake its parked withdrawal saga and re-call Sign. The payload lists the
 * approvers — that operator set is part of the dual-control audit trail.
 *
 * `EventPublisher` is injected; production wires Kafka (kafkajs), tests/local wire
 * the in-memory collector below.
 */
export type SigningApprovalGrantedEvent = ReturnType<typeof buildApprovalGrantedEvent>;

export interface EventPublisher {
  publish(topic: string, partitionKey: string, event: SigningApprovalGrantedEvent): Promise<void>;
}

export interface ApprovalGrantedInput {
  approvalId: string;
  withdrawalId: string;
  tier: KeyTier;
  approvers: string[];
  traceId?: string;
}

/** Build + validate the enveloped event against the shared schema registry. */
export function buildApprovalGrantedEvent(input: ApprovalGrantedInput, clock: Clock, producer: string) {
  const now = clock.now().toISOString();
  const envelope: Envelope = {
    eventId: ulid(),
    eventType: "signing.approval.granted",
    schemaVersion: 1,
    occurredAt: now,
    producedAt: now,
    producer,
    traceId: input.traceId ?? input.withdrawalId,
    idempotencyKey: input.approvalId, // dedupe: one grant per approval
    partitionKey: input.approvalId, // TOPICS.SIGNING_APPROVAL_GRANTED is keyed by approvalId
  };
  // `.parse` is the producer-side validation every Crypto Rails service does
  // before publish, so a malformed event can never reach the bus.
  return SigningApprovalGranted.parse({
    ...envelope,
    payload: {
      approvalId: input.approvalId,
      withdrawalId: input.withdrawalId,
      tier: input.tier,
      approvers: input.approvers,
    },
  });
}

export const APPROVAL_GRANTED_TOPIC = TOPICS.SIGNING_APPROVAL_GRANTED.name;

/** Collects emitted events in memory — for tests and local single-process runs. */
export class InMemoryPublisher implements EventPublisher {
  readonly published: Array<{ topic: string; partitionKey: string; event: SigningApprovalGrantedEvent }> = [];
  async publish(topic: string, partitionKey: string, event: SigningApprovalGrantedEvent): Promise<void> {
    this.published.push({ topic, partitionKey, event });
  }
}

/**
 * Narrow shape of a kafkajs Producer — declared locally so the core doesn't take a
 * hard dependency on the client. In prod: `new Kafka(...).producer()`.
 */
export interface KafkaProducerLike {
  send(args: {
    topic: string;
    messages: Array<{ key: string; value: string }>;
  }): Promise<unknown>;
}

export class KafkaPublisher implements EventPublisher {
  constructor(private readonly producer: KafkaProducerLike) {}
  async publish(topic: string, partitionKey: string, event: SigningApprovalGrantedEvent): Promise<void> {
    await this.producer.send({ topic, messages: [{ key: partitionKey, value: JSON.stringify(event) }] });
  }
}
