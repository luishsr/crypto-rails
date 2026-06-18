# 06 — Data Lake & Analytics Platform

> The analytics and compliance data platform: how operational truth (the immutable
> ledger and the Kafka event backbone) flows into a governed lakehouse that serves
> reconciliation, regulatory reporting, risk, P&L and ML — without ever becoming a
> second source of truth for value.

**Cardinal rule:** the lake is **derived, read-only, and never authoritative for
value**. `ledger-core` (Postgres) is the source of truth for value; the chain is the
source of truth for facts ([`00-overview.md`](00-overview.md)). The lake is an
append-only, reproducible *copy* optimised for analysis, with retention and PII
governance the OLTP stores don't carry.

## Ingestion sources

Two feeds, mirroring the platform's two halves:

1. **Ledger CDC (the spine).** `ledger.posting.recorded` — the transactional outbox
   projection of every committed double-entry transaction (`topics.ts`, retention
   `-1`). This is the authoritative financial feed: balances in the lake are *derived
   by summing it*, exactly as the ledger derives them, so the lake's books can be
   proven equal to the ledger's. Delivered via the outbox relay (poller or Postgres
   **logical replication** / Debezium) → Kafka → sink. See
   [`05-event-processing.md`](05-event-processing.md) §outbox.
2. **Event backbone.** Chain and saga facts — `chain.deposit.*`, `chain.reorg.*`,
   `withdrawal.*`, `signing.approval.granted` — give the lake the *behavioural* and
   *operational* context (latencies, reorg incidence, approval timelines) the ledger
   alone doesn't hold.

Plus periodic **on-chain balance snapshots** (via `node-gateway`) and the **address
inventory** (from `wallet`) for reconciliation.

## Pipeline (medallion: bronze → silver → gold)

```mermaid
flowchart LR
  subgraph OLTP["Operational (source of truth)"]
    PG[(ledger-core<br/>PostgreSQL)]
    K{{Kafka backbone}}
    NG[node-gateway<br/>on-chain balances]
    WAL[wallet<br/>address inventory]
  end

  PG -- outbox / logical replication --> K
  K -- ledger.posting.recorded --> BRONZE
  K -- chain.* / withdrawal.* / approval.* --> BRONZE
  NG -- daily balance snapshots --> BRONZE
  WAL -- address dim --> BRONZE

  subgraph LAKE["Lakehouse (S3 + Iceberg/Parquet)"]
    BRONZE[(Bronze<br/>raw, immutable, schema-on-read)]
    SILVER[(Silver<br/>cleaned, typed, deduped, conformed)]
    GOLD[(Gold<br/>marts: balances, P&L, recon, reg)]
    BRONZE --> SILVER --> GOLD
  end

  GOLD --> RECON[Reconciliation]
  GOLD --> REG[Regulatory reporting]
  GOLD --> RISK[Risk & exposure]
  GOLD --> PNL[P&L / treasury]
  GOLD --> ML[ML: fraud / fat-finger baselining]
  ML -. baselines/allowlists .-> SIGN[signing-service policy]
```

- **Bronze** — raw landing. Every event/CDC row appended exactly as received
  (envelope + payload), immutable, partitioned by `eventType`/date. Schema-on-read;
  no business logic. This is the replay-able system of record *for the lake*.
- **Silver** — cleaned and conformed. Deduplicated on `idempotencyKey` (the same
  anchor used operationally — at-least-once delivery means bronze can hold dupes),
  typed (Money decoded to exact decimal, never float), and modelled into conformed
  tables: `postings`, `transactions`, `deposits`, `withdrawals`, `reorgs`,
  `approvals`, `address_dim`, `asset_dim`.
- **Gold** — business marts ready for consumption: per-account/asset **balances**
  (running sum of silver postings), **P&L** (`FEE_INCOME` − `NETWORK_FEE`),
  **reconciliation** breaks, **regulatory** extracts, **risk** exposures.

Format: **Apache Iceberg** tables over **Parquet** on **S3** — ACID snapshots,
schema evolution, time-travel (reproduce any past report) and partition evolution,
queryable by Spark/Trino/Athena. Iceberg's snapshot isolation lets analysts read a
consistent view while ingestion appends.

## Use cases

| Use case | Inputs (gold) | What it produces |
|---|---|---|
| **Reconciliation** | silver postings → balances, on-chain snapshots, address dim | per-asset `Σ ledger == Σ on-chain` attestation; breaks → `SUSPENSE` (see [`02`](02-business-processes.md) §e) |
| **Regulatory reporting** | deposits, withdrawals, approvals, address/identity | Travel-Rule extracts, SAR support, jurisdictional filings |
| **Risk & exposure** | balances, in-flight, per-chain reorg incidence | hot-wallet float exposure, per-chain settlement risk, concentration |
| **P&L / treasury** | `FEE_INCOME`, `NETWORK_FEE`, spreads | net fee revenue, gas-cost attribution, treasury rebalancing signals |
| **ML — fraud / fat-finger baselining** | historical amounts, destinations, velocity | per-user/asset distributions that feed the signer's fat-finger + velocity guards |

The ML loop is deliberately **advisory and bounded**: the lake computes *baselines*
(typical amount/velocity/destination distributions) that inform the
`signing-service` policy data (fat-finger bounds, allowlists), but the signer remains
the authority and enforces hard, human-set caps. The lake never gets to *authorise* a
movement — separation of duties extends to analytics.

## Data contracts

- The **envelope + payload schemas** (`packages/events/src/*`) *are* the data
  contract; bronze stores them verbatim, silver transforms are versioned against
  `schemaVersion`. A breaking producer change bumps the version
  ([`05`](05-event-processing.md)); silver branches on it, so historical data stays
  readable.
- **Money is exact, always.** Decoded from `{asset, units, scale}` into a fixed-point
  decimal; **no float anywhere in the pipeline** (1e18 wei overflows float64). Sums
  are computed in integer minor units, presented at `scale`.
- **Idempotency is the join/dedup key** end to end, so the lake's exactly-once
  *effect* matches the platform's.

## PII handling & governance

Crypto is pseudonymous but custody is not — we hold KYC'd identities and addresses
that are personal data under GDPR.

- **Tiered classification & minimisation.** Bronze isolates raw PII; silver/gold
  reference a **tokenised `user_id`**, not names/emails. Identity attributes live in
  a separate, access-controlled identity domain joined only under entitlement.
- **Encryption & access.** Encryption at rest (S3 SSE/KMS) and in transit; column-/
  row-level access control via the catalog; all access audited.
- **Right to erasure vs immutable ledger.** The ledger is legally an immutable
  financial record (retained for the regulatory period); we satisfy erasure by
  **crypto-shredding** the identity linkage (drop the token→identity mapping) so the
  financial fact survives for audit while the person is no longer identifiable.
- **Retention.** Mirrors the operational contract and the law: financial postings
  long-lived (regulatory minimum, e.g. 5–7 y), `approval.granted` 1 y operationally
  but extended in-lake for audit, `block.observed`-grade telemetry expired quickly.
  Retention is encoded as Iceberg table policies, not tribal knowledge.

## Why this shape

A custodian's hardest questions are *"do the books match the chain?"* and *"prove
what happened."* Both demand an **immutable, reproducible, time-travellable** copy of
truth that is *separate* from the systems that move money (so analytics load never
threatens settlement, and analysts can never mutate the ledger). The medallion
lakehouse on Iceberg gives exactly that: bronze for replay, silver for trust, gold
for answers — all derived, never authoritative.

## Cross-links

- The CDC outbox that feeds the spine → [`05-event-processing.md`](05-event-processing.md)
- Reconciliation process → [`02-business-processes.md`](02-business-processes.md) §e
- Compliance capability → [`01-business-capabilities.md`](01-business-capabilities.md)
- The signer policy the ML loop informs → [`08-security-wallets.md`](08-security-wallets.md)
- ADRs: `0005-double-entry-ledger-postgres.md`, `0007-idempotency-and-exactly-once.md`
