# ADR-0008: gRPC/Protobuf as the cross-team (Go↔TS) contract

- Status: Accepted
- Date: 2026-06
- Deciders: Crypto Architecture, Core Banking, Platform
- Tags: contracts, grpc, protobuf, buf, integration, governance

## Context

The platform is split by language and by team along the sync/async seam: the **Go**
core-banking team owns `ledger-core`; the **TypeScript** crypto team owns the
orchestrator, signer, wallet, indexer, gateway, and gas-oracle. Where these worlds meet —
`crypto-orchestrator → ledger-core`, `→ signing-service`, `chain-indexer → wallet` — the
interface is a **command**, synchronous and strongly typed, distinct from the async
*facts* on Kafka (ADR-0001).

The JD makes this a first-class responsibility: *"Act as the technical translator between
the multiple teams. You will ensure that API contracts (gRPC/Protobuf) are strictly
defined and that data consistency is maintained across both ledgers."* So the contract
mechanism must:

- Be **strict and machine-checked** — a Go server and a TS client cannot drift.
- **Generate types for both languages** from one source so the "translation" is automated,
  not tribal.
- **Govern breaking changes** so a contract edit can't silently break a cross-team
  consumer in CI.
- Encode money safely (no float; wei overflows `int64` / `float64`).

## Decision

**gRPC over Protocol Buffers is the cross-team contract**, with **`buf` for lint and
breaking-change governance**, and **one-source code generation** for both stacks.

- **`proto/*/v1/*.proto` is the single source of truth** for sync interfaces:
  `ledger.proto` (`LedgerService`), `signing.proto` (`SigningService`), `wallet.proto`
  (`WalletService`). Commands live here; past-tense facts live in the Kafka event schemas.
- **One generate, two languages** (`buf.gen.yaml`): Go types + gRPC into
  `services/ledger-core/gen` (the Go team's stack) and TS (`protobuf-es` / `connect-es`)
  into `packages/proto-gen/src` (the crypto stack). `make proto` = `buf generate`. The
  generated code *is* the "technical translator": one schema, two type-safe stubs, zero
  hand-written DTOs to drift.
- **Governance is mechanical** (`buf.yaml`): `buf lint` (STANDARD) on every change and
  `buf breaking` against `main` with the **`FILE`** rule — *no breaking change within a
  major version*, protecting cross-team consumers. Wired into the Makefile
  (`proto-lint`) and CI.
- **`v1` package suffix** (`cryptorails.ledger.v1`) reserves a path for a future major
  version side-by-side, mirroring the event `schemaVersion` policy (ADR-0007).
- **Money is the frozen `Money` message** (`{asset, units(string), scale}`) — identical in
  shape to the zod `Money` — so value crosses the language boundary without float.

## Alternatives considered

### A. REST + OpenAPI (JSON over HTTP)
- **Pros:** ubiquitous, human-readable, great tooling/browser support, easy to curl.
- **Cons (rejected for the *internal command* plane):** the contract is a *document*, and
  code/schema drift is real unless rigidly policed; JSON has **no native big-integer / no
  64-bit-safe number** — wei and large sats silently lose precision in `float64` (the one
  thing money cannot tolerate). gRPC gives a binary, strongly-typed, codegen-first contract
  with first-class streaming and lower latency for the hot internal path
  (`PostTransaction`/`Reserve` p99 < 25 ms). REST/OpenAPI remains the right choice for
  *external/public* APIs (the Banking API edge), not for the strict Go↔TS internal seam.

### B. GraphQL
- **Pros:** flexible client-driven queries; strong typing; one endpoint; great for
  aggregating read models for a UI.
- **Cons (rejected):** GraphQL optimizes *flexible reads for clients*; our internal seam is
  a small set of **fixed, side-effecting commands** (`Reserve`, `Sign`, `PostTransaction`)
  where flexibility is a liability, not a feature. Resolver/N+1 complexity, weaker
  breaking-change tooling than `buf`, and no inherent big-int money type. Wrong shape for a
  command plane between two services.

### C. Sharing a database (the crypto services read/write the ledger's tables directly)
- **Pros:** no API to define; "just query it"; no serialization.
- **Cons (strongly rejected):** the **anti-pattern** this architecture exists to prevent.
  It couples every consumer to the ledger's *physical schema*, destroys the single-writer
  invariant (ADR-0005: balanced, immutable, idempotent postings enforced *only* through
  `PostTransaction`), erases team ownership boundaries, and makes the most sensitive,
  most-regulated store an open shared surface. Data ownership in
  [`04-microservices.md`](../architecture/04-microservices.md) is explicit: *single-writer
  per dataset; everyone else reads a copy or asks the owner over gRPC.* A shared DB is the
  opposite of a strict contract.

### D. A hand-rolled / language-native RPC (custom JSON-RPC, or a TS-only tRPC-style layer)
- **Pros:** minimal tooling; tRPC gives lovely end-to-end TS types.
- **Cons (rejected):** tRPC and TS-native schemes are **single-language** — they can't
  serve the Go team, which is the entire point of a *cross-team* contract. A bespoke
  JSON-RPC reinvents codegen, validation, and breaking-change governance that `buf` +
  Protobuf already provide as a mature, polyglot, industry-standard toolchain.

## Consequences

### Positive
- **No drift**: one schema generates both the Go server stub and the TS client; a contract
  change that isn't reflected in both fails to compile.
- **Breaking changes caught in CI**: `buf breaking` (`FILE`) blocks a backward-incompatible
  edit before it reaches a consumer — the literal artifact behind "strictly defined
  contracts across teams."
- **Float-free money** across the boundary via the frozen `Money` message.
- **Performance**: binary Protobuf + HTTP/2 multiplexing suits the low-latency internal
  hot path; first-class streaming is available if needed.
- **Clear seams**: commands (gRPC) vs facts (Kafka) are visibly separated, reinforcing the
  data-ownership model.

### Negative
- **Codegen step** (`buf generate`) and generated artifacts in the tree; a build
  prerequisite (`make proto`).
- **Less human-friendly** than JSON for ad-hoc debugging / curl; needs `grpcurl`/reflection.
- **A second contract system** alongside the zod event schemas (two governance lanes:
  `buf breaking` for gRPC, the `schemaVersion` rule for events).

### Mitigations
- `make proto` / `make proto-lint` make generation and governance one command;
  breaking-change checking runs in CI against `main`.
- The two contract lanes share **one philosophy** (ADR-0007): never break within a major
  version; additive is free; the frozen `Money` shape spans both.
- gRPC reflection + `grpcurl` and the in-repo proto comments keep the contract debuggable.

## Related
- [ADR-0001](0001-event-driven-architecture.md) — the *facts* (Kafka) side; gRPC is the *commands* side.
- [ADR-0005](0005-double-entry-ledger-postgres.md) — `LedgerService` and the `Money` type this contract carries.
- [ADR-0007](0007-idempotency-and-exactly-once.md) — the shared "never break within a major version" evolution policy.
- [ADR-0012](0012-monorepo-and-polyglot-tooling.md) — why one repo lets a proto edit + Go + TS land atomically.
- Architecture: [`04-microservices.md`](../architecture/04-microservices.md) (data ownership), [`00-overview.md`](../architecture/00-overview.md).
</content>
