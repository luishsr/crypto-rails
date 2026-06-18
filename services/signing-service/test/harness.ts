import { randomBytes } from "node:crypto";
import { SigningService, type SigningServiceDeps } from "../src/core/service.js";
import type { KeyTier, Policy, SignRequest } from "../src/grpc/signing.js";
import type { CustodySigner } from "../src/custody/signer.js";
import { MpcSigner } from "../src/custody/mpcSigner.js";
import { HsmSigner } from "../src/custody/hsmSigner.js";
import { StaticPolicyProvider, defaultPolicy, type PolicyKey } from "../src/core/policyProvider.js";
import {
  ApprovalManager,
  InMemoryApprovalStore,
  InMemoryAuditLog,
  StaticOperatorRegistry,
} from "../src/core/approvals.js";
import { InMemoryVelocityStore } from "../src/io/velocityStore.js";
import { InMemoryIdempotencyStore } from "../src/io/idempotencyStore.js";
import { InMemoryKillSwitch } from "../src/io/killSwitch.js";
import { InMemoryNonceGuard } from "../src/io/nonceGuard.js";
import { InMemoryHistoryStore } from "../src/io/historyStore.js";
import { InMemoryPublisher } from "../src/io/publisher.js";
import { nullLogger } from "../src/io/logger.js";
import type { Clock } from "../src/core/clock.js";
import type { FatFingerConfig } from "../src/core/fatFinger.js";
import type { TierConfig } from "../src/core/tier.js";

/** ETH-scale helpers (1e18 minor units per ETH). */
export const ETH = (whole: number): string => (BigInt(whole) * 10n ** 18n).toString();
export const ETH_FRAC = (numerator: bigint, denom: bigint): string =>
  ((numerator * 10n ** 18n) / denom).toString();

function policy(tier: KeyTier, over: Partial<Policy> = {}): Policy {
  const base: Policy = {
    asset: "ETH",
    tier,
    maxPerTxMinor: ETH(5),
    maxDailyMinor: ETH(10),
    requiredApprovals: tier === "hot" ? 0 : tier === "warm" ? 2 : 3,
    destinationAllowlist: [],
    requireAllowlist: false,
  };
  return { ...base, ...over };
}

const DEFAULT_POLICIES: Record<PolicyKey, Policy> = {
  "ETH:hot": policy("hot"),
  "ETH:warm": policy("warm", { maxPerTxMinor: ETH(100), maxDailyMinor: ETH(200) }),
  "ETH:cold": policy("cold", { maxPerTxMinor: ETH(1000), maxDailyMinor: ETH(2000) }),
};

// Most controls are exercised in the HOT tier, so default thresholds keep test
// amounts hot (warm only at 100 ETH); tier routing itself is tested separately.
const DEFAULT_TIER_CONFIG: TierConfig = {
  ETH: { warmAtOrAbove: ETH(100), coldAtOrAbove: ETH(1000) },
};

const DEFAULT_FAT_FINGER: FatFingerConfig = {
  absoluteMaxMinor: ETH(10000),
  outlierMultiplier: 10n,
  minSamplesForOutlier: 5,
  outlierFloorMinor: ETH_FRAC(1n, 10n), // 0.1 ETH
};

export interface HarnessOptions {
  policies?: Record<PolicyKey, Policy>;
  tierConfig?: TierConfig;
  fatFinger?: Partial<FatFingerConfig>;
  gasCeiling?: Record<string, string>;
  operators?: string[];
  clock?: Clock;
  signers?: Partial<Record<KeyTier, CustodySigner>>;
}

export interface Harness {
  service: SigningService;
  publisher: InMemoryPublisher;
  velocity: InMemoryVelocityStore;
  history: InMemoryHistoryStore;
  killSwitch: InMemoryKillSwitch;
  signers: Record<KeyTier, CustodySigner>;
}

export function makeHarness(opts: HarnessOptions = {}): Harness {
  const clock: Clock = opts.clock ?? { now: () => new Date("2026-06-16T12:00:00.000Z") };
  const publisher = new InMemoryPublisher();
  const velocity = new InMemoryVelocityStore();
  const history = new InMemoryHistoryStore();
  const killSwitch = new InMemoryKillSwitch();

  const signers: Record<KeyTier, CustodySigner> = {
    hot: opts.signers?.hot ?? new MpcSigner("test-hot", { n: 5, t: 3 }),
    warm: opts.signers?.warm ?? new MpcSigner("test-warm", { n: 5, t: 3 }),
    cold: opts.signers?.cold ?? new HsmSigner("test-cold"),
  };

  const approvals = new ApprovalManager(
    new InMemoryApprovalStore(),
    new StaticOperatorRegistry(opts.operators ?? ["ops-alice", "ops-bob", "ops-carol"]),
    new InMemoryAuditLog(clock),
    clock,
  );

  const deps: SigningServiceDeps = {
    tierConfig: opts.tierConfig ?? DEFAULT_TIER_CONFIG,
    policyProvider: new StaticPolicyProvider(opts.policies ?? DEFAULT_POLICIES, defaultPolicy),
    signers,
    velocity,
    idempotency: new InMemoryIdempotencyStore(),
    killSwitch,
    nonceGuard: new InMemoryNonceGuard(),
    history,
    approvals,
    publisher,
    clock,
    logger: nullLogger,
    fatFinger: { ...DEFAULT_FAT_FINGER, ...opts.fatFinger },
    gasCeilingMinor: opts.gasCeiling ?? { ETH: ETH(1) },
    producer: "signing-service@test",
  };

  return { service: new SigningService(deps), publisher, velocity, history, killSwitch, signers };
}

let seq = 0;

/** Build a SignRequest with sane HOT defaults; override any field per test. */
export function signReq(over: Partial<SignRequest> = {}): SignRequest {
  seq += 1;
  return {
    idempotencyKey: over.idempotencyKey ?? `saga-${seq}`,
    tier: over.tier ?? "hot",
    family: over.family ?? "evm",
    chain: over.chain ?? "ethereum",
    fromAddress: over.fromAddress ?? "0xfromOmnibusHotWallet",
    toAddress: over.toAddress ?? "0xdestUserWithdrawalAddr",
    amountMinor: over.amountMinor ?? ETH_FRAC(5n, 10n), // 0.5 ETH
    asset: over.asset ?? "ETH",
    maxFeeMinor: over.maxFeeMinor ?? ETH_FRAC(1n, 100n), // 0.01 ETH
    sighashes: over.sighashes ?? [Uint8Array.from(randomBytes(32))],
    unsignedTx: over.unsignedTx ?? new Uint8Array(),
    context: over.context ?? { user_id: "user-1" },
  };
}
