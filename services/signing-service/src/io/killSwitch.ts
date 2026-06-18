import type { Redis } from "ioredis";

/**
 * Global KILL-SWITCH — the break-glass control. When engaged, the signer refuses
 * to produce ANY signature regardless of tier or policy. It is the last line of
 * defence for an active incident (suspected key compromise, a runaway
 * orchestrator, an exchange-wide halt): flip one flag and value stops moving on
 * chain immediately, everywhere, without a redeploy.
 *
 * Stored in Redis so it is shared across every signer replica and survives a
 * restart — you cannot accidentally "un-halt" by bouncing a pod. Engaging is a
 * privileged, audited admin action.
 */
export interface KillSwitch {
  isEngaged(): Promise<boolean>;
  engage(reason: string): Promise<void>;
  reset(): Promise<void>;
  reason(): Promise<string | null>;
}

const FLAG_KEY = "signer:kill-switch";

export class RedisKillSwitch implements KillSwitch {
  constructor(private readonly redis: Redis) {}

  async isEngaged(): Promise<boolean> {
    return (await this.redis.exists(FLAG_KEY)) === 1;
  }
  async engage(reason: string): Promise<void> {
    await this.redis.set(FLAG_KEY, reason);
  }
  async reset(): Promise<void> {
    await this.redis.del(FLAG_KEY);
  }
  async reason(): Promise<string | null> {
    return this.redis.get(FLAG_KEY);
  }
}

export class InMemoryKillSwitch implements KillSwitch {
  private engaged: string | null = null;

  async isEngaged(): Promise<boolean> {
    return this.engaged !== null;
  }
  async engage(reason: string): Promise<void> {
    this.engaged = reason;
  }
  async reset(): Promise<void> {
    this.engaged = null;
  }
  async reason(): Promise<string | null> {
    return this.engaged;
  }
}
