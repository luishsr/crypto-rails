import { makeLogger } from "./io/logger.js";
import { systemClock } from "./core/clock.js";
import { MpcSigner } from "./custody/mpcSigner.js";
import { HsmSigner } from "./custody/hsmSigner.js";
import type { CustodySigner } from "./custody/signer.js";
import { SigningService } from "./core/service.js";
import { createSigningServer } from "./io/server.js";
import { StaticPolicyProvider, defaultPolicy } from "./core/policyProvider.js";
import {
  ApprovalManager,
  InMemoryApprovalStore,
  InMemoryAuditLog,
  StaticOperatorRegistry,
} from "./core/approvals.js";
import { InMemoryVelocityStore } from "./io/velocityStore.js";
import { InMemoryIdempotencyStore } from "./io/idempotencyStore.js";
import { InMemoryKillSwitch } from "./io/killSwitch.js";
import { InMemoryNonceGuard } from "./io/nonceGuard.js";
import { InMemoryHistoryStore } from "./io/historyStore.js";
import { InMemoryPublisher } from "./io/publisher.js";
import type { KeyTier } from "./grpc/signing.js";
import type { TierConfig } from "./core/tier.js";
import type { FatFingerConfig } from "./core/fatFinger.js";

// Re-export the pure core + ports so tests and sibling services can import them.
export * from "./grpc/signing.js";
export * from "./core/errors.js";
export * from "./core/tier.js";
export * from "./core/policy.js";
export * from "./core/policyProvider.js";
export * from "./core/fatFinger.js";
export * from "./core/fingerprint.js";
export * from "./core/secp256k1.js";
export * from "./core/approvals.js";
export * from "./core/clock.js";
export * from "./core/service.js";
export * from "./custody/signer.js";
export * from "./custody/mpcSigner.js";
export * from "./custody/hsmSigner.js";
export * from "./io/velocityStore.js";
export * from "./io/idempotencyStore.js";
export * from "./io/killSwitch.js";
export * from "./io/nonceGuard.js";
export * from "./io/historyStore.js";
export * from "./io/publisher.js";
export * from "./io/server.js";
export * from "./io/logger.js";

const log = makeLogger("signing-service");

/**
 * Demo tier thresholds (minor units, 1e18 scale for ETH). 1 ETH escalates HOT→WARM,
 * 25 ETH escalates WARM→COLD. In prod these come from the signed policy artifact.
 */
const TIER_CONFIG: TierConfig = {
  ETH: { warmAtOrAbove: "1000000000000000000", coldAtOrAbove: "25000000000000000000" },
  USDC: { warmAtOrAbove: "50000000000", coldAtOrAbove: "500000000000" }, // 1e6 scale: 50k / 500k
};

const FAT_FINGER: FatFingerConfig = {
  // ~10,000 ETH absolute per-tx sanity bound — catches the classic "18 extra zeros".
  absoluteMaxMinor: "10000000000000000000000",
  outlierMultiplier: 10n,
  minSamplesForOutlier: 5,
  outlierFloorMinor: "100000000000000000", // 0.1 ETH; below this never a fat-finger
};

const GAS_CEILING: Record<string, string> = {
  ETH: "500000000000000000", // 0.5 ETH max fee per tx, ever
  USDC: "500000000000000000",
};

/** A small panel of authorised operators for the local demo (prod: IdP + HW tokens). */
const OPERATORS = ["ops-alice", "ops-bob", "ops-carol", "ops-dave"];

/**
 * DEMO ONLY: the well-known Anvil account #0 private key. When SIGNING_HOT_KEY is
 * unset we seed the HOT omnibus MPC key from it, so the on-chain `from` address is
 * the pre-funded devnet account 0xf39Fd6…92266 and withdrawals actually broadcast.
 * In production no scalar is ever provided — the key only exists as MPC shares.
 */
const ANVIL_ACCOUNT0_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

function buildService(): SigningService {
  const clock = systemClock;
  const hotKey = process.env.SIGNING_HOT_KEY ?? ANVIL_ACCOUNT0_KEY;
  // hot + warm share the online MPC cluster (different key ids); cold is the HSM.
  const signers: Record<KeyTier, CustodySigner> = {
    hot: new MpcSigner("hot-omnibus", { n: 5, t: 3 }, hotKey),
    warm: new MpcSigner("warm-omnibus", { n: 7, t: 5 }),
    cold: new HsmSigner("cold-omnibus"),
  };
  const audit = new InMemoryAuditLog(clock);
  const approvals = new ApprovalManager(
    new InMemoryApprovalStore(),
    new StaticOperatorRegistry(OPERATORS),
    audit,
    clock,
  );

  return new SigningService({
    tierConfig: TIER_CONFIG,
    policyProvider: new StaticPolicyProvider({}, defaultPolicy),
    signers,
    velocity: new InMemoryVelocityStore(),
    idempotency: new InMemoryIdempotencyStore(),
    killSwitch: new InMemoryKillSwitch(),
    nonceGuard: new InMemoryNonceGuard(),
    history: new InMemoryHistoryStore(),
    approvals,
    publisher: new InMemoryPublisher(),
    clock,
    logger: log,
    fatFinger: FAT_FINGER,
    gasCeilingMinor: GAS_CEILING,
    producer: `signing-service@${process.env.HOSTNAME ?? "local"}`,
  });
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 50052);
  // NOTE: the local demo wires IN-MEMORY ports so it runs with zero infra. The
  // Redis-backed implementations (RedisVelocityStore, RedisIdempotencyStore,
  // RedisKillSwitch, RedisNonceGuard, RedisHistoryStore) and KafkaPublisher are
  // drop-in replacements for production — same interfaces, swapped in here.
  const service = buildService();
  const server = createSigningServer(service, log);
  server.listen(port, () => log.info("signing-service listening (HTTP shim for local gRPC)", { port }));

  const shutdown = (): void => {
    server.close(() => {
      log.info("shutdown complete");
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (process.env.NODE_ENV !== "test") {
  void main();
}
