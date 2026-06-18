# ADR-0006: Reorg & finality — two-phase deposits and compensating rollback

- Status: Accepted
- Date: 2026-06
- Deciders: Crypto Architecture, Core Banking
- Tags: blockchain, reorg, finality, consistency, ledger, indexer

## Context

Blockchain finality is **probabilistic**, not instantaneous. A transaction included in a
block can be *un-included* if the canonical chain reorganizes (a reorg) onto a competing
fork. The deeper the block, the less likely — but the probability is never exactly zero,
and it varies enormously by chain (Bitcoin's PoW tip is shallowly reversible; high-throughput
PoS/short-block-time chains like BSC and Polygon reorg more often and deeper). The JD calls
this out: engineers must *"handle edge cases like chain reorgs, dropped transactions, or
sudden gas spikes."*

The tension:

- **UX wants speed.** Users expect to *see* an incoming deposit within seconds, not wait
  many minutes for finality.
- **Money wants certainty.** We must never let *spendable* value rest on a fact that a
  reorg can revoke — or we hand out funds that never really arrived.
- **Finality is per-asset, not a constant.** "Enough confirmations" for BTC ≠ for ETH ≠
  for Polygon. A single global N is wrong for everyone.
- **The ledger is immutable** (ADR-0005): we cannot "undo" a posting — only post a
  *compensating* one.

## Decision

Treat a deposit as a **fact observed over time** and credit value in **two phases**, with
**per-asset confirmation thresholds** and **compensating rollback** on reorg.

- **Per-asset finality config**, not a constant. The `chain-indexer` confirmation table
  sets `requiredConfirmations` per asset (it travels on the `chain.deposit.detected`
  event payload alongside the current `confirmations`). High-reorg chains get higher
  thresholds; the gateway's consistency guard (ADR-0004) feeds it a *consistent* head so
  the count is trustworthy.
- **Two-phase deposit (detected → confirmed).** The indexer emits
  `chain.deposit.detected` as soon as an inbound transfer to a user deposit address
  appears in a block (NOT yet final). The orchestrator posts a credit to
  **`pending_incoming`** — visible to the user as "pending," **not spendable**. When
  confirmations reach the per-asset threshold, the indexer emits
  `chain.deposit.confirmed`; the orchestrator moves `pending_incoming → available`
  (spendable). `GetBalance` exposes `available`, `reserved`, and `pending_incoming`
  distinctly. Value becomes spendable **only** at phase two.
- **Reorg-safe ingestion.** The indexer keeps a block-hash history **ring buffer**
  (`reorg.ts`) of depth `historyDepth`; on a head change it walks to the **common
  ancestor**, and emits `chain.reorg.detected{ depth, newTipHash, orphanedTxHashes }`.
  Per-chain ordering (topics keyed by `chain`) guarantees the rewind sees blocks in
  sequence.
- **Rollback via compensating transactions.** The orchestrator treats a reorg as
  **routine compensation**: for each orphaned deposit it reverses the `pending_incoming`
  credit with an *equal and opposite* posting (the ledger is append-only — ADR-0005 — so
  we never delete, we post the inverse). A confirmed (final) deposit is, by construction,
  below the reorg horizon and untouched.
- **Withdrawal side.** A reorg/drop/replace of an *outbound* tx surfaces as
  `withdrawal.failed{ reason: dropped|replaced|reverted }`; the saga compensates with
  `ReleaseReservation` (the reserved funds return to `available`). Symmetric two-phase:
  `Reserve` before broadcast, `CommitReservation` only on finality.
- **Beyond the buffer = incident.** A reorg deeper than `historyDepth` (`beyondBuffer`)
  **pages an operator** — final value may be invalid and a human must reconcile;
  `chain.reorg.detected` is retained 90 d as an incident-grade fact.

## Alternatives considered

### A. Wait-for-N-confirmations only — credit once, after finality (no pending phase)
- **Pros:** simplest and safe; one credit, no rollback path, no `pending_incoming` state.
- **Cons (rejected as the *whole* model):** a user who deposits BTC stares at *nothing*
  for ~an hour, or ETH for minutes — terrible UX for a "modern money" product, and a
  support-ticket generator ("where's my money?"). We keep the *safety* of wait-for-N for
  **spendability**, but add a *non-spendable pending* phase so the user gets immediate
  feedback. Two phases is wait-for-N **plus** good UX, not instead of it.

### B. Optimistic crediting — credit as *spendable* on first detection, claw back on reorg
- **Pros:** instant spendable funds; best-feeling UX.
- **Cons (rejected):** lets users **spend value that a reorg can revoke**, then forces a
  clawback against a balance that may already be *gone* (withdrawn, traded). That's an
  unbacked liability and a fraud vector (deposit → spend → reorg). For a custodian this is
  unacceptable: spendable value must never rest on a revocable fact. The pending phase
  gives the *feeling* of speed (the user sees it) without the *risk* (they can't spend it).

### C. A single global confirmation constant (e.g. "12 confs for everything")
- **Pros:** trivial config; one number to reason about.
- **Cons (rejected):** finality is not uniform. 12 confs is wasteful-slow for some chains
  and *dangerously shallow* for high-reorg ones. A constant is simultaneously too slow for
  UX and too risky for safety depending on the asset. Per-asset config is the only correct
  model — it's data, tuned per chain's real reorg behavior.

### D. Trust an external "finality" / receipt API from a managed provider
- **Pros:** offload reorg tracking; less indexer code.
- **Cons (rejected):** outsources the *correctness* of our money to a third party's
  opaque heuristic, in the critical path of crediting value; and it ties to ADR-0004's
  rejection of trusting a single provider's view. We track confirmations and reorgs
  ourselves against a consistency-guarded median head we control, so a forked/lagging
  provider can never silently mis-credit.

## Consequences

### Positive
- **Reorg-safe by construction**: spendable value only exists past per-asset finality, so
  a reorg can at most revoke a *pending* (non-spendable) credit — a clean compensating
  reversal, no clawback against spent funds.
- **Good UX without risk**: users see deposits immediately as "pending."
- **Per-asset correctness**: each chain's threshold matches its real reorg profile.
- **Immutability preserved**: rollback is a compensating posting, so the audit trail shows
  *both* the credit and its reversal — nothing is erased (ADR-0005).
- **Reorgs are routine, not exceptional**: the orchestrator models compensation as a
  normal path, and per-chain ordering makes the rewind deterministic.

### Negative
- **More states & code**: `pending_incoming` vs `available`, ring-buffer history,
  common-ancestor walks, compensating-posting logic, dropped/replaced withdrawal
  detection.
- **Latency to spendable** is the per-asset finality window (an inherent, deliberate cost).
- **A deep reorg beyond the buffer is unrecoverable automatically** and needs a human.

### Mitigations
- The buffer depth `historyDepth` is sized comfortably beyond each chain's realistic
  reorg depth; `beyondBuffer` pages an operator and the 90 d `chain.reorg.detected`
  retention supports forensic reconciliation.
- The consistency guard (ADR-0004) ensures confirmation counts come from a trustworthy
  median head, not one lagging/forked node.
- Idempotency (ADR-0007): chain events carry deterministic keys `(chain, txHash,
  logIndex|vout)`, so re-evaluating the same fact after a reorg never double-applies.
- Per-`chain` partition ordering (ADR-0001) guarantees the indexer/orchestrator see blocks
  — and the rewind — in sequence.

## Related
- [ADR-0001](0001-event-driven-architecture.md) — per-`chain` ordering and replay that the rewind relies on.
- [ADR-0004](0004-self-hosted-vs-managed-rpc.md) — the consistency-guarded head that makes confirmations trustworthy.
- [ADR-0005](0005-double-entry-ledger-postgres.md) — immutability: rollback is a compensating posting, and `pending_incoming` vs `available`.
- [ADR-0007](0007-idempotency-and-exactly-once.md) — deterministic keys make reorg re-evaluation safe.
- Architecture: [`00-overview.md`](../architecture/00-overview.md) (Flow 1/2), [`04-microservices.md`](../architecture/04-microservices.md) (chain-indexer), [`08-security-wallets.md`](../architecture/08-security-wallets.md).
</content>
