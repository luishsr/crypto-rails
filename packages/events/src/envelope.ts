import { z } from "zod";

/**
 * Every message on the bus is wrapped in this envelope. It is the one piece of
 * structure shared by ALL topics so that infra concerns (tracing, idempotency,
 * versioning, replay) are uniform regardless of payload.
 *
 * Design notes:
 *  - `idempotencyKey` is the deduplication anchor. Kafka is at-least-once, so
 *    every consumer that mutates state MUST upsert on this key. For chain events
 *    it is derived deterministically from (chain, txHash, logIndex) so a replay
 *    of the same on-chain fact carries the same key.
 *  - `schemaVersion` lets producers evolve payloads without a stop-the-world
 *    migration. Consumers branch on it; we never reuse a version for a breaking
 *    change (see ADR-0007).
 *  - `traceId` threads a single user action across the sync (gRPC) and async
 *    (Kafka) halves of the platform so a deposit can be followed end to end.
 *  - `partitionKey` is surfaced explicitly (not just left to the broker) because
 *    ordering guarantees are per-partition. We key on the entity whose ordering
 *    matters — usually the user or the address — never round-robin.
 */
export const Envelope = z.object({
  eventId: z.string().ulid(),
  eventType: z.string(), // e.g. "chain.deposit.confirmed"
  schemaVersion: z.number().int().positive(),
  occurredAt: z.string().datetime(), // when the fact became true (not when published)
  producedAt: z.string().datetime(), // when this message was emitted
  producer: z.string(), // service name + instance, for forensics
  traceId: z.string(),
  idempotencyKey: z.string(),
  partitionKey: z.string(),
});
export type Envelope = z.infer<typeof Envelope>;

/** A fully-typed message: envelope + a validated payload. */
export type Event<TType extends string, TPayload> = Envelope & {
  eventType: TType;
  payload: TPayload;
};

/** Helper to build a Zod schema for a concrete event = envelope ∧ payload. */
export function event<TType extends string, TPayload extends z.ZodTypeAny>(
  eventType: TType,
  payload: TPayload
) {
  return Envelope.extend({
    eventType: z.literal(eventType),
    payload,
  });
}
