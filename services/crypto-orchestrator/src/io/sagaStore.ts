import type { Redis } from "ioredis";
import type { SagaState, SagaStore } from "../core/sagaState.js";

/**
 * Redis-backed saga persistence. Redis (not Postgres) because saga state is hot,
 * per-withdrawal, and reconstructible from the event log if ever lost — it is
 * coordination state, not the ledger's source of truth for value. What makes the
 * saga restart-safe is simply that this state OUTLIVES the process: a crash loses
 * nothing, because `status` is durable here.
 */
export class RedisSagaStore implements SagaStore {
  constructor(private readonly redis: Redis) {}

  private key(withdrawalId: string): string {
    return `saga:withdrawal:${withdrawalId}`;
  }
  private approvalKey(approvalId: string): string {
    return `saga:approval:${approvalId}`; // index: approvalId -> withdrawalId
  }

  async load(withdrawalId: string): Promise<SagaState | null> {
    const raw = await this.redis.get(this.key(withdrawalId));
    return raw === null ? null : (JSON.parse(raw) as SagaState);
  }

  /** Atomic create-if-absent (SET NX): a duplicate request returns the original row. */
  async create(state: SagaState): Promise<SagaState> {
    const ok = await this.redis.set(this.key(state.withdrawalId), JSON.stringify(state), "NX");
    if (ok === "OK") return state;
    const existing = await this.load(state.withdrawalId);
    return existing ?? state;
  }

  async save(state: SagaState): Promise<void> {
    const tx = this.redis.multi();
    tx.set(this.key(state.withdrawalId), JSON.stringify(state));
    if (state.approvalId) tx.set(this.approvalKey(state.approvalId), state.withdrawalId);
    await tx.exec();
  }

  async findByApproval(approvalId: string): Promise<SagaState | null> {
    const withdrawalId = await this.redis.get(this.approvalKey(approvalId));
    return withdrawalId === null ? null : this.load(withdrawalId);
  }
}

/**
 * In-memory store for tests and local single-process runs. Deep-clones on the way
 * in and out so it behaves like a real serialising store (no shared references),
 * which is what makes the redelivery/idempotency tests meaningful.
 */
export class InMemorySagaStore implements SagaStore {
  private readonly rows = new Map<string, string>();
  private readonly approvals = new Map<string, string>();

  async load(withdrawalId: string): Promise<SagaState | null> {
    const raw = this.rows.get(withdrawalId);
    return raw === undefined ? null : (JSON.parse(raw) as SagaState);
  }

  async create(state: SagaState): Promise<SagaState> {
    if (this.rows.has(state.withdrawalId)) {
      return (await this.load(state.withdrawalId)) ?? state;
    }
    this.rows.set(state.withdrawalId, JSON.stringify(state));
    return state;
  }

  async save(state: SagaState): Promise<void> {
    this.rows.set(state.withdrawalId, JSON.stringify(state));
    if (state.approvalId) this.approvals.set(state.approvalId, state.withdrawalId);
  }

  async findByApproval(approvalId: string): Promise<SagaState | null> {
    const id = this.approvals.get(approvalId);
    return id === undefined ? null : this.load(id);
  }
}
