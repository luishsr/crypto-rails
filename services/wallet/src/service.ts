import { deriveAddress, type ChainConfig } from "./core/derivation.js";
import { type AddressStore, type AddressRecord, toRecord } from "./io/addressStore.js";

/**
 * WalletService implements proto/wallet/v1/wallet.proto. It owns address
 * lifecycle but no private keys. Two RPCs:
 *   - DeriveDepositAddress: idempotent allocation of ONE address per user/asset.
 *   - ResolveAddress: hot-path reverse lookup used by the indexer at high RPS.
 *
 * In CI the connect-es server stubs are generated from the proto; here the
 * methods are plain async functions wired to an HTTP shim so the repo runs
 * offline. The shapes mirror the proto messages exactly.
 */
export interface DeriveRequest {
  userId: string;
  chain: string;
  asset: string;
}
export interface DeriveResponse {
  address: string;
  derivationPath: string;
  kind: "deposit";
}
export interface ResolveResponse {
  userId: string; // "" => not ours
  asset: string;
  kind: AddressRecord["kind"] | "unspecified";
}

export class WalletService {
  constructor(
    private readonly chains: Map<string, ChainConfig>,
    private readonly store: AddressStore
  ) {}

  async deriveDepositAddress(req: DeriveRequest): Promise<DeriveResponse> {
    const cfg = this.chains.get(req.chain);
    if (!cfg) throw new Error(`unsupported chain: ${req.chain}`);

    // Idempotent: a user keeps the SAME deposit address across calls so they can
    // safely reuse a QR code, and we don't sprawl addresses to sweep.
    const existing = await this.store.findByUser(req.chain, req.asset, req.userId);
    if (existing) {
      return { address: existing.address, derivationPath: existing.derivationPath, kind: "deposit" };
    }

    const index = await this.store.nextIndex(req.chain);
    const derived = deriveAddress(cfg, index);
    const record = toRecord(derived, { userId: req.userId, chain: req.chain, asset: req.asset, index });
    await this.store.put(record);
    return { address: derived.address, derivationPath: derived.derivationPath, kind: "deposit" };
  }

  async resolveAddress(chain: string, address: string): Promise<ResolveResponse> {
    const rec = await this.store.resolve(chain, address);
    if (!rec) return { userId: "", asset: "", kind: "unspecified" };
    return { userId: rec.userId, asset: rec.asset, kind: rec.kind };
  }
}
