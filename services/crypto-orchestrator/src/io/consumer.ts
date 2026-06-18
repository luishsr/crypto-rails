import type { Consumer, EachMessagePayload } from "kafkajs";
import {
  TOPICS,
  WithdrawalRequested,
  WithdrawalConfirmed,
  WithdrawalFailed,
  SigningApprovalGranted,
  DepositDetected,
  DepositConfirmed,
  ReorgDetected,
} from "@crypto-rails/events";
import type { WithdrawalSaga } from "../core/withdrawalSaga.js";
import type { DepositSaga } from "../core/depositSaga.js";
import type { Logger } from "./logger.js";

/** Every topic the orchestrator consumes (deposit + withdrawal + approval facts). */
export const CONSUMED_TOPICS: string[] = [
  TOPICS.WITHDRAWAL_REQUESTED.name,
  TOPICS.SIGNING_APPROVAL_GRANTED.name,
  TOPICS.WITHDRAWAL_CONFIRMED.name,
  TOPICS.WITHDRAWAL_FAILED.name,
  TOPICS.CHAIN_DEPOSIT_DETECTED.name,
  TOPICS.CHAIN_DEPOSIT_CONFIRMED.name,
  TOPICS.CHAIN_REORG_DETECTED.name,
];

/**
 * Kafka ingress. Parses + RE-VALIDATES every message against the events registry
 * (producers validate, consumers re-validate — defence in depth) and dispatches
 * to the right saga handler.
 *
 * IDEMPOTENCY: Kafka is at-least-once, so handlers MUST be safe to re-run. They
 * are, because all saga progress is keyed on the withdrawal/deposit identity (the
 * saga store + the ledger's idempotency keys), so a redelivered message converges
 * to the same state. We therefore let an exception bubble: kafkajs will redeliver,
 * which — given idempotent handlers — is exactly the recovery we want. A poison
 * message that fails every time is the only thing that needs a DLQ (see README).
 */
export class OrchestratorConsumer {
  constructor(
    private readonly consumer: Consumer,
    private readonly withdrawal: WithdrawalSaga,
    private readonly deposit: DepositSaga,
    private readonly log: Logger,
  ) {}

  async start(): Promise<void> {
    await this.consumer.subscribe({ topics: CONSUMED_TOPICS, fromBeginning: false });
    await this.consumer.run({
      eachMessage: (payload) => this.onMessage(payload),
    });
  }

  private async onMessage({ topic, message }: EachMessagePayload): Promise<void> {
    const raw = message.value?.toString();
    if (!raw) return;
    const json: unknown = JSON.parse(raw);

    switch (topic) {
      case TOPICS.WITHDRAWAL_REQUESTED.name: {
        const evt = WithdrawalRequested.parse(json);
        await this.withdrawal.onRequested(evt.payload, evt.traceId);
        break;
      }
      case TOPICS.SIGNING_APPROVAL_GRANTED.name: {
        const evt = SigningApprovalGranted.parse(json);
        await this.withdrawal.onApprovalGranted(evt.payload);
        break;
      }
      case TOPICS.WITHDRAWAL_CONFIRMED.name: {
        const evt = WithdrawalConfirmed.parse(json);
        await this.withdrawal.onConfirmed(evt.payload);
        break;
      }
      case TOPICS.WITHDRAWAL_FAILED.name: {
        const evt = WithdrawalFailed.parse(json);
        await this.withdrawal.onFailed(evt.payload);
        break;
      }
      case TOPICS.CHAIN_DEPOSIT_DETECTED.name: {
        const evt = DepositDetected.parse(json);
        await this.deposit.onDetected(evt.payload);
        break;
      }
      case TOPICS.CHAIN_DEPOSIT_CONFIRMED.name: {
        const evt = DepositConfirmed.parse(json);
        await this.deposit.onConfirmed(evt.payload);
        break;
      }
      case TOPICS.CHAIN_REORG_DETECTED.name: {
        const evt = ReorgDetected.parse(json);
        await this.deposit.onReorg(evt.payload);
        break;
      }
      default:
        this.log.warn("message on unhandled topic", { topic });
    }
  }
}
