import type { DerivedAddress } from "../core/derivation.js";

/**
 * Address registry. Two access patterns with very different shapes:
 *
 *  1. Allocation (write, low RPS): the next free derivation index per (chain),
 *     and the forward record user -> address. Source of truth is Postgres; this
 *     interface abstracts it so the gRPC layer and tests don't care.
 *
 *  2. Resolution (read, VERY high RPS): address -> user, hit on EVERY inbound
 *     transfer the indexer sees. This is served from Redis (see 09-high-load.md)
 *     with Postgres as the backing store on cache miss. Returning null = "not
 *     ours, ignore" — the common case, so it must be cheap.
 */
export interface AddressRecord {
  userId: string;
  chain: string;
  asset: string;
  address: string;
  derivationPath: string;
  index: number;
  kind: "deposit" | "hot" | "cold";
}

export interface AddressStore {
  /** Reserve and return the next derivation index for a chain (atomic). */
  nextIndex(chain: string): Promise<number>;
  put(record: AddressRecord): Promise<void>;
  /** Hot-path reverse lookup. address is normalized (lowercased for EVM). */
  resolve(chain: string, address: string): Promise<AddressRecord | null>;
  /** Idempotency: a user gets ONE deposit address per (chain, asset). */
  findByUser(chain: string, asset: string, userId: string): Promise<AddressRecord | null>;
}

/** In-memory store for local run + tests. Prod swaps in Redis+Postgres. */
export class MemAddressStore implements AddressStore {
  private indices = new Map<string, number>();
  private byAddress = new Map<string, AddressRecord>();
  private byUser = new Map<string, AddressRecord>();

  private addrKey(chain: string, address: string): string {
    return `${chain}:${address.toLowerCase()}`;
  }
  private userKey(chain: string, asset: string, userId: string): string {
    return `${chain}:${asset}:${userId}`;
  }

  async nextIndex(chain: string): Promise<number> {
    const next = (this.indices.get(chain) ?? 0) + 1;
    this.indices.set(chain, next);
    return next;
  }
  async put(record: AddressRecord): Promise<void> {
    this.byAddress.set(this.addrKey(record.chain, record.address), record);
    this.byUser.set(this.userKey(record.chain, record.asset, record.userId), record);
  }
  async resolve(chain: string, address: string): Promise<AddressRecord | null> {
    return this.byAddress.get(this.addrKey(chain, address)) ?? null;
  }
  async findByUser(chain: string, asset: string, userId: string): Promise<AddressRecord | null> {
    return this.byUser.get(this.userKey(chain, asset, userId)) ?? null;
  }
}

export function toRecord(
  derived: DerivedAddress,
  meta: { userId: string; chain: string; asset: string; index: number }
): AddressRecord {
  return {
    userId: meta.userId,
    chain: meta.chain,
    asset: meta.asset,
    address: derived.address,
    derivationPath: derived.derivationPath,
    index: meta.index,
    kind: "deposit",
  };
}
