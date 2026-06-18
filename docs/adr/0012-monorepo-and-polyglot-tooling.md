# ADR-0012: Polyglot monorepo and tooling (Go + TypeScript + Solidity)

- Status: Accepted
- Date: 2026-06
- Deciders: Crypto Architecture, Core Banking, Platform/DevOps
- Tags: monorepo, tooling, ci, polyglot, ownership

## Context

Crypto Rails spans three languages bound by shared contracts:

- **Go** — `ledger-core`, the synchronous banking core (zero-dependency, stdlib-only —
  see its `go.mod` rationale).
- **TypeScript** — the six async/sync crypto services (orchestrator, indexer, signer,
  wallet, gateway, gas-oracle) plus shared `packages/` (`events`, `proto-gen`).
- **Solidity** — the on-chain custody primitives (`RailsToken`, `RailsNFT`,
  `DepositForwarder`, `ForwarderFactory`, `BatchDisburser`).

These are not independent: a Protobuf change (ADR-0008) must regenerate **both** the Go
stub and the TS stub *together*; an event-schema change (`packages/events`, ADR-0007) ripples
to every TS producer/consumer; the CREATE2 deposit address the Solidity `ForwarderFactory`
deploys must match what the TS `wallet` derives off-chain. The JD frames the role as the
*"technical translator between multiple teams … ensuring API contracts are strictly defined
and data consistency is maintained,"* with a *"clone to running end-to-end local stack in
two commands"* developer-experience goal (the `Makefile`).

The question: **one repo or many?**

## Decision

**A single polyglot monorepo**, wired by per-language native tooling under one root:

- **npm workspaces** (root `package.json`) for the TS services and `packages/*` — one
  install, one `npm run build|test|typecheck|lint --workspaces`, shared `tsconfig.base.json`.
- **A Go module** for `ledger-core` (`github.com/soaresluis/crypto-rails/services/ledger-core`),
  deliberately stdlib-only so it `go build`s reproducibly in air-gapped CI with no module
  proxy.
- **`buf`** as the contract toolchain (`buf.yaml`/`buf.gen.yaml`): one `proto/` tree
  generates Go *and* TS stubs and governs lint + breaking changes across teams (ADR-0008).
- **Foundry + solc 0.8.35** (`contracts/foundry.toml`) for the Solidity build/test, pinned
  and offline (tests run without forge-std / svm download).
- **One `Makefile`** as the unified entrypoint over all three toolchains: `make proto`
  (buf), `make go-build|go-test`, `make ts-build|ts-typecheck`, `make contracts-build|
  contracts-test`, and `make up`/`down`/`seed`/`e2e` for the full local stack. The goal:
  **clone → `make proto && make up` → running end-to-end.**
- **CI runs every language's gate** plus `buf lint`/`buf breaking` against `main`, so a
  cross-cutting change is validated as one unit.

Ownership boundaries are expressed **in-repo** (directory ownership / CODEOWNERS): the Go
team owns `services/ledger-core` + `proto/ledger`, the crypto team owns the TS services +
`proto/{signing,wallet}` + `packages/`, contracts have their own owners — while everyone
sees and reviews the *shared* contract edits in the same PR.

## Alternatives considered

### A. Polyrepo — one repository per service/language, contracts in a shared package
- **Pros:** strong physical isolation; independent CI/release cadence; smaller checkouts;
  per-repo access control is trivial.
- **Cons (rejected):** the load-bearing problem is **cross-cutting contract changes**, and
  polyrepo makes those *atomically impossible*. A Protobuf or event-schema change becomes a
  multi-repo dance: publish a new contract package version, open PRs in each consumer, bump
  versions, merge in order — a window where the Go server and TS client are on *different*
  contract versions is exactly the "data consistency across teams" failure the architecture
  must prevent. You also can't run/test the **end-to-end flow** (deposit→ledger→withdrawal
  across all services) from one checkout, undermining the "two commands to a running stack"
  goal. The translator role is far harder when the contract and its consumers live in
  different repos with version skew.

### B. Monorepo with a single heavyweight build system (Bazel / Nx / Pants across all langs)
- **Pros:** hermetic, reproducible builds; fine-grained caching; first-class polyglot graph;
  scales to very large orgs.
- **Cons (rejected for this stage):** high adoption cost and a steep learning curve; fights
  the *idiomatic* per-language tools (Go's own toolchain, npm, Foundry) that engineers
  already know; overkill for ~7 services. We get the monorepo's atomic-change benefit
  *without* the heavyweight build system by composing native tools under a thin `Makefile`.
  Bazel is a credible *future* migration if the build graph outgrows `make` + workspaces,
  not a day-one need.

### C. Monorepo but force one language / one runtime
- **Pros:** uniform tooling; one CI lane; simplest ownership.
- **Cons (rejected):** the language split is **deliberate and correct** — the banking core
  is Go (the team's stack, stdlib-only for a minimal supply-chain surface on the money
  path; goroutine concurrency for the ACID writer), the async crypto services are
  TypeScript (event-loop I/O concurrency, the team's expertise — the JD's "Node.js/TS
  mastery"), and on-chain logic is *necessarily* Solidity. Forcing one runtime would put the
  wrong tool on a critical path. Polyglot is a feature; the monorepo just makes it cohere.

### D. Git submodules (one repo referencing others)
- **Pros:** some code-sharing while keeping separate histories.
- **Cons (rejected):** submodules combine the worst of both — the version-skew and
  multi-PR friction of polyrepo *plus* notorious tooling sharp edges (detached HEADs,
  forgotten pointer bumps). They don't deliver the atomic cross-language change a true
  monorepo gives.

## Consequences

### Positive
- **Atomic cross-language changes**: a proto edit + regenerated Go stub + regenerated TS
  stub + updated callers land in **one PR**, reviewed and CI-gated together — the contract
  and all consumers can never be on skewed versions (directly serves "data consistency
  across teams").
- **One-command onboarding**: `make proto && make up` brings up the full stack; a single
  `make e2e` exercises deposit + withdrawal across every service.
- **Shared packages without publishing**: `packages/events` and `packages/proto-gen` are
  consumed via workspaces — no internal registry, no version-bump churn.
- **Idiomatic per-language tooling** retained (Go toolchain, npm, buf, Foundry) under one
  roof; clear in-repo ownership boundaries.
- **Reproducible, offline-friendly CI**: stdlib-only Go and pinned offline Foundry/solc
  build without network fetches.

### Negative
- **Coupled CI**: a naïve setup rebuilds/tests everything on any change (slower as it
  grows).
- **Mixed-toolchain cognitive load**: contributors touch Go, TS, Solidity, buf, and
  Foundry conventions in one tree.
- **Coarser access control** than per-repo (everyone can *see* everything).
- **`make` as the orchestrator** has limits versus a real polyglot build graph.

### Mitigations
- CI uses **path filters / affected-target** selection so only changed languages' gates run
  (and grows into Bazel/Nx — Alt B — if the graph demands it).
- **CODEOWNERS / directory ownership** enforces review boundaries even though the code is
  co-located; the most sensitive path (`ledger-core`) stays stdlib-only and narrowly owned.
- The `Makefile` is the documented single entrypoint (`make help`), keeping the
  multi-toolchain surface approachable.

## Related
- [ADR-0008](0008-grpc-protobuf-contracts.md) — the buf-governed contracts that most benefit from atomic monorepo changes.
- [ADR-0007](0007-idempotency-and-exactly-once.md) — `packages/events` schema versioning shipped as shared workspace code.
- [ADR-0002](0002-custodial-vs-noncustodial.md) / [ADR-0009](0009-transaction-batching-and-throughput.md) — the Solidity custody/batching contracts that share the repo.
- Architecture: [`00-overview.md`](../architecture/00-overview.md), [`04-microservices.md`](../architecture/04-microservices.md); `Makefile`, `buf.yaml`, `buf.gen.yaml`, `contracts/`.
</content>
