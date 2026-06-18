import { describe, it, expect } from "vitest";
import type { ChainConfig } from "../src/core/derivation.js";
import { MemAddressStore } from "../src/io/addressStore.js";
import { WalletService } from "../src/service.js";

const chains = new Map<string, ChainConfig>([
  ["ethereum", { chain: "ethereum", family: "evm", coinType: 60, accountXpub: "xpub-eth", addressPrefix: "0x" }],
  ["bitcoin", { chain: "bitcoin", family: "utxo", coinType: 0, accountXpub: "zpub-btc", addressPrefix: "bc1" }],
]);

describe("WalletService", () => {
  it("derives a deterministic, well-shaped EVM address", async () => {
    const svc = new WalletService(chains, new MemAddressStore());
    const r = await svc.deriveDepositAddress({ userId: "u1", chain: "ethereum", asset: "ETH" });
    expect(r.address).toMatch(/^0x[0-9a-f]{40}$/);
    expect(r.derivationPath).toBe("m/44'/60'/0'/0/1");
  });

  it("is idempotent: same user+asset keeps the same address", async () => {
    const svc = new WalletService(chains, new MemAddressStore());
    const a = await svc.deriveDepositAddress({ userId: "u1", chain: "ethereum", asset: "ETH" });
    const b = await svc.deriveDepositAddress({ userId: "u1", chain: "ethereum", asset: "ETH" });
    expect(a.address).toBe(b.address);
  });

  it("gives different users different addresses (monotonic index)", async () => {
    const svc = new WalletService(chains, new MemAddressStore());
    const a = await svc.deriveDepositAddress({ userId: "u1", chain: "ethereum", asset: "ETH" });
    const b = await svc.deriveDepositAddress({ userId: "u2", chain: "ethereum", asset: "ETH" });
    expect(a.address).not.toBe(b.address);
  });

  it("resolves a derived address back to its user, and is empty for unknown", async () => {
    const svc = new WalletService(chains, new MemAddressStore());
    const a = await svc.deriveDepositAddress({ userId: "u1", chain: "ethereum", asset: "ETH" });
    const hit = await svc.resolveAddress("ethereum", a.address.toUpperCase()); // case-insensitive
    expect(hit.userId).toBe("u1");
    const miss = await svc.resolveAddress("ethereum", "0xdeadbeef");
    expect(miss.userId).toBe("");
  });
});
