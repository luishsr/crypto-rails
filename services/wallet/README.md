# wallet

Owns **address lifecycle**, holds **no private keys**. Two responsibilities:

1. **Deposit-address derivation** — deterministic per-user receive addresses from
   an extended *public* key (xpub/zpub). Receive-address derivation needs no
   secret, so this service stays out of the custody blast radius. Signing lives
   in [`signing-service`](../signing-service/README.md).
2. **Address → user resolution** — the hot path the [`chain-indexer`](../chain-indexer/README.md)
   hits on every inbound transfer to attribute funds. Served from Redis, backed
   by Postgres; `userId == ""` means "not ours, ignore" (the common case).

Implements [`proto/wallet/v1/wallet.proto`](../../proto/wallet/v1/wallet.proto).

```mermaid
flowchart LR
  U[Banking API] -- DeriveDepositAddress --> W[wallet]
  W -- xpub + BIP44 path --> A[(address registry<br/>Postgres + Redis)]
  IDX[chain-indexer] -- ResolveAddress (high RPS) --> W
  W -. signing is elsewhere .-> S[signing-service]
```

## Idempotency & derivation

A user gets **one** deposit address per `(chain, asset)` — calling `Derive`
again returns the same address (safe QR reuse, fewer addresses to sweep).
Addresses follow BIP44: `m/44'/{coinType}'/0'/0/{index}` (EVM coinType 60, BTC 0).

> **Showcase note.** Real derivation uses BIP32 non-hardened child derivation
> (`@scure/bip32`) plus chain-specific encoding (keccak checksum / bech32). To
> run offline with no dependencies, `core/derivation.ts` substitutes a
> deterministic HMAC stand-in with the *same interface and paths* — only the
> curve math is stubbed, and it is clearly marked as such.

## Run / test

```bash
npm run start -w @crypto-rails/wallet   # HTTP shim on :50054 (gRPC in prod)
npm run test  -w @crypto-rails/wallet
```
