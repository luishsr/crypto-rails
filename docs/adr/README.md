# Architecture Decision Records

An **ADR** captures a single architectural decision: the forces in play, the option
we chose, the alternatives we rejected, and the consequences we accept. They are
**immutable** — we don't rewrite history; a reversed decision gets a new ADR that
supersedes the old one. We use the lightweight **MADR** style (Context · Decision ·
Alternatives considered · Consequences · Related), because the *alternatives* section
is where the real reasoning lives.

These records are the *why* behind the conventions stated in
[`../architecture/00-overview.md`](../architecture/00-overview.md). The architecture
docs (`00`–`09`) describe **what** the system is; the ADRs explain **why** it is that
way, with the tradeoffs made explicit so a future engineer can tell a deliberate
choice from an accident.

| # | Title | Status | One-line summary |
|---|---|---|---|
| [0001](0001-event-driven-architecture.md) | Event-driven architecture on Kafka/MSK | Accepted | A partitioned, replayable log backbone bridges the synchronous banking core and the asynchronous chains. |
| [0002](0002-custodial-vs-noncustodial.md) | Custody model: custodial omnibus, non-custodial optional later | Accepted | Custodial omnibus + internal ledger for the MVP; a non-custodial mode is an additive later option, not a rewrite. |
| [0003](0003-mpc-vs-hsm.md) | Key management: tiered MPC + HSM | Accepted | Threshold-ECDSA MPC for hot/warm throughput, air-gapped HSM for cold reserves — matched to blast radius. |
| [0004](0004-self-hosted-vs-managed-rpc.md) | RPC: self-hosted nodes with managed failover | Accepted | A self-hosted fleet (tier 0) plus managed providers (tier 1) arbitrated by `node-gateway` for a composed 99.99%. |
| [0005](0005-double-entry-ledger-postgres.md) | Immutable double-entry ledger on PostgreSQL | Accepted | ACID double-entry on Postgres, money as integer minor units, debit-negative/credit-positive; not event-sourcing, not a balances table. |
| [0006](0006-reorg-and-finality-handling.md) | Reorg & finality: two-phase deposits + compensation | Accepted | Per-asset confirmation thresholds, detected→confirmed two-phase crediting, reorg rollback via compensating ledger entries. |
| [0007](0007-idempotency-and-exactly-once.md) | Exactly-once *effect* via idempotency + outbox | Accepted | At-least-once delivery + deterministic dedup keys + transactional outbox = exactly-once effect, plus the schema-versioning policy. |
| [0008](0008-grpc-protobuf-contracts.md) | gRPC/Protobuf as the cross-team contract | Accepted | Protobuf is the Go↔TS contract, governed by `buf` lint + breaking-change checks; not REST, GraphQL, or a shared DB. |
| [0009](0009-transaction-batching-and-throughput.md) | Outbound transaction batching | Accepted | Multicall / batched-UTXO payouts with backpressure amortise per-tx cost; trading a bounded latency window for throughput and gas. |
| [0010](0010-redis-state-and-caching.md) | Redis for hot state & caching | Accepted | Redis holds derived/rebuildable hot state (address map, nonces, cursors, velocity, saga status); authoritative value never lives only in Redis. |
| [0011](0011-signing-policy-and-failsafes.md) | Signing policy as data + fail-safes | Accepted | The signer owns keys *and* a data-driven policy engine (caps, velocity, allowlist, dual-control, fat-finger, gas-spike, kill-switch), isolated from orchestration. |
| [0012](0012-monorepo-and-polyglot-tooling.md) | Polyglot monorepo & tooling | Accepted | One repo for Go + TS + Solidity, wired by npm workspaces + a Go module + buf + Foundry; atomic cross-language contract changes over a polyrepo. |

> Note on cross-links: a few of the `00`–`09` architecture documents reference ADRs by
> earlier working titles (e.g. `0005-money-and-sign-convention`,
> `0007-event-schema-evolution`, `0002-custody-tiers-and-mpc`,
> `0011-signing-policy-as-data`). The canonical filenames are the ones in the table
> above; the subject matter is the same — money/sign convention lives in
> [0005](0005-double-entry-ledger-postgres.md), schema evolution in
> [0007](0007-idempotency-and-exactly-once.md), custody tiers across
> [0002](0002-custodial-vs-noncustodial.md)/[0003](0003-mpc-vs-hsm.md), and signing
> policy in [0011](0011-signing-policy-and-failsafes.md).
</content>
</invoke>
