import type { Redis } from "ioredis";

/**
 * The slice of WalletService (proto/wallet/v1/wallet.proto) the indexer needs:
 * the reverse address->user lookup it hits on every credit at high RPS. Modeled
 * as an interface so the gRPC client is injected and the hot-path caching logic
 * can be tested against an in-memory fake.
 */
export interface AddressResolution {
  /** "" from the RPC means "not one of ours" — we surface that as null upstream. */
  readonly userId: string;
  readonly asset: string;
  readonly kind: number; // AddressKind enum value
}

export interface WalletService {
  resolveAddress(chain: string, address: string): Promise<AddressResolution>;
}

/**
 * A Redis read-through cache in front of WalletService. The indexer resolves the
 * recipient of every credit in every block; without a cache that is a gRPC round
 * trip per output and would dominate block-processing latency. WalletService
 * itself is Redis-backed, but a *local* cache also collapses the "not ours"
 * answers (the vast majority of mainnet addresses) which would otherwise be the
 * bulk of the traffic.
 *
 * Negative results are cached with a short TTL: a previously-unknown address can
 * later be derived for a user, so we must not cache "not ours" forever. Positive
 * results are effectively immutable (an address belongs to one user for life)
 * and cached long.
 */
export class CachingWalletResolver {
  constructor(
    private readonly inner: WalletService,
    private readonly redis: Redis,
    private readonly positiveTtlSeconds = 30 * 24 * 60 * 60, // 30d: address->user is permanent
    private readonly negativeTtlSeconds = 5 * 60, // 5m: address may become ours later
  ) {}

  private key(chain: string, address: string): string {
    // Addresses are case-insensitive on EVM; normalise so we don't miss on case.
    return `walletcache:${chain}:${address.toLowerCase()}`;
  }

  /** Returns the owning user/asset, or null when the address is not ours. */
  async resolve(chain: string, address: string): Promise<AddressResolution | null> {
    const k = this.key(chain, address);
    const cached = await this.redis.get(k);
    if (cached !== null) {
      return cached === "" ? null : (JSON.parse(cached) as AddressResolution);
    }

    const res = await this.inner.resolveAddress(chain, address);
    if (res.userId === "") {
      await this.redis.set(k, "", "EX", this.negativeTtlSeconds);
      return null;
    }
    await this.redis.set(k, JSON.stringify(res), "EX", this.positiveTtlSeconds);
    return res;
  }
}

/**
 * Concrete WalletService client. Production talks gRPC
 * (cryptorails.wallet.v1.WalletService); to keep this repo buildable with no
 * network and no generated stubs, the transport is a thin JSON-over-HTTP shim
 * around the SAME ResolveAddress method — exactly the pattern ledger-core uses
 * for its offline transport. Swapping in the generated gRPC client is a
 * constructor change; nothing above this line moves.
 */
export class HttpWalletService implements WalletService {
  constructor(private readonly baseUrl: string) {}

  async resolveAddress(chain: string, address: string): Promise<AddressResolution> {
    // wallet service exposes the REST route POST /v1/resolve and returns proto-JSON
    // camelCase: { userId, asset, kind } where kind is a STRING ("deposit" |
    // "hot" | "cold" | "unspecified"). userId === "" means "not ours". (The real
    // gRPC client is a constructor swap; the message shape is identical.)
    const res = await fetch(`${this.baseUrl}/v1/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chain, address }),
    });
    if (!res.ok) throw new Error(`ResolveAddress failed: ${res.status}`);
    const body = (await res.json()) as { userId?: string; asset?: string; kind?: string };
    return { userId: body.userId ?? "", asset: body.asset ?? "", kind: KIND_VALUE[body.kind ?? ""] ?? 0 };
  }
}

/** Map the wallet service's AddressKind string back to the proto enum ordinal. */
const KIND_VALUE: Record<string, number> = {
  unspecified: 0,
  deposit: 1,
  hot: 2,
  cold: 3,
}
