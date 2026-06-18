-- =============================================================================
-- Crypto Rails — ledger-core canonical schema
-- =============================================================================
-- This is the system of record for VALUE. Everything here is in service of four
-- properties, in priority order:
--
--   1. CORRECTNESS  — double-entry: every transaction nets to zero per asset.
--   2. IMMUTABILITY — the journal is append-only; history is a fact, never edited.
--   3. ACID         — a transaction and all its postings commit atomically or not
--                     at all, under PostgreSQL's MVCC isolation.
--   4. AUDITABILITY — an outbox streams every posting to the data lake (CDC).
--
-- The Go application (internal/ledger) enforces the SAME invariants before it
-- ever reaches the database. The constraints below are defence in depth: even a
-- buggy or malicious writer that bypasses the app cannot leave the ledger in an
-- inconsistent state. In a banking core you assert the invariant everywhere you
-- possibly can.
--
-- Money: amounts are stored as NUMERIC(78,0) of MINOR units (cents, satoshi,
-- wei) — never floats. 78 digits comfortably holds a uint256 (max ~1.2e77), so
-- even raw wei values round-trip exactly. `scale` records how many fractional
-- digits the minor unit represents, for display only; arithmetic is integral.
-- =============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- accounts: balance buckets. The (owner_id, asset, type) tuple is what gives an
-- account its meaning; `id` is an opaque ULID. Note there is NO balance column:
-- balances are always derived by summing postings, so a cached balance can never
-- silently drift from the journal.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS accounts (
    id          TEXT PRIMARY KEY,
    -- mirrors cryptorails.ledger.v1.AccountType (1=USER_WALLET, 2=OMNIBUS_HOT,
    -- 3=OMNIBUS_COLD, 4=FEE_INCOME, 5=NETWORK_FEE, 6=IN_FLIGHT, 7=SUSPENSE).
    type        SMALLINT NOT NULL CHECK (type BETWEEN 1 AND 7),
    owner_id    TEXT NOT NULL,                 -- customer id, or 'TREASURY' for pooled accounts
    asset       TEXT NOT NULL,                 -- 'USD', 'ETH', 'BTC', ...
    scale       INTEGER NOT NULL CHECK (scale >= 0),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- transactions: the atomic unit of value movement. Immutable once written.
-- `idempotency_key` is UNIQUE: replaying the same key (Kafka is at-least-once)
-- collides on this index instead of double-posting. `fingerprint` is a content
-- hash so the app can tell a benign replay (same key, same payload) from key
-- reuse with a different payload (a bug/attack).
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS transactions (
    id              TEXT PRIMARY KEY,
    idempotency_key TEXT,                      -- nullable: some internal posts are unkeyed
    reference       TEXT NOT NULL,             -- human-readable, e.g. 'deposit:0xabc:logIndex=3'
    fingerprint     TEXT NOT NULL,
    metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,  -- immutable audit trail (chain, tx_hash, confirmations)
    posted_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The idempotency guarantee, expressed as a database invariant. A partial index
-- lets unkeyed internal transactions coexist while still making every PRESENT
-- key globally unique.
CREATE UNIQUE INDEX IF NOT EXISTS uq_transactions_idempotency_key
    ON transactions (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- ----------------------------------------------------------------------------
-- postings: the immutable legs. Sign convention (ADR-0005): credits positive,
-- debits negative. These rows are the ledger; everything else is derived.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS postings (
    id             TEXT PRIMARY KEY,
    transaction_id TEXT NOT NULL REFERENCES transactions (id),
    account_id     TEXT NOT NULL REFERENCES accounts (id),
    asset          TEXT NOT NULL,
    units          NUMERIC(78, 0) NOT NULL,    -- signed minor units; 78 digits >= uint256
    scale          INTEGER NOT NULL CHECK (scale >= 0),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_postings_account ON postings (account_id);
CREATE INDEX IF NOT EXISTS ix_postings_txn     ON postings (transaction_id);

-- A posting's asset/scale MUST match the account it targets — you cannot post
-- BTC into a USD account. Enforced as a trigger because it is a cross-table check.
CREATE OR REPLACE FUNCTION assert_posting_matches_account() RETURNS trigger AS $$
DECLARE
    acc_asset TEXT;
    acc_scale INTEGER;
BEGIN
    SELECT asset, scale INTO acc_asset, acc_scale FROM accounts WHERE id = NEW.account_id;
    IF acc_asset IS DISTINCT FROM NEW.asset OR acc_scale IS DISTINCT FROM NEW.scale THEN
        RAISE EXCEPTION 'posting %/% does not match account % (%/%)',
            NEW.asset, NEW.scale, NEW.account_id, acc_asset, acc_scale;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_posting_matches_account ON postings;
CREATE TRIGGER trg_posting_matches_account
    BEFORE INSERT ON postings
    FOR EACH ROW EXECUTE FUNCTION assert_posting_matches_account();

-- ----------------------------------------------------------------------------
-- THE DOUBLE-ENTRY INVARIANT, in the database.
--
-- A transaction's postings must net to ZERO for every asset. We express this as
-- a CONSTRAINT TRIGGER that is DEFERRABLE INITIALLY DEFERRED: it runs at COMMIT
-- time, AFTER all of a transaction's legs have been inserted, so a multi-leg
-- write is checked as a whole rather than leg-by-leg. If any asset's legs do not
-- sum to zero, the entire database transaction is rolled back.
--
-- This is the single most important line of defence in the whole system: it is
-- mathematically impossible to COMMIT money into existence.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION assert_transaction_balanced() RETURNS trigger AS $$
DECLARE
    bad RECORD;
BEGIN
    FOR bad IN
        SELECT asset, SUM(units) AS net
        FROM postings
        WHERE transaction_id = NEW.transaction_id
        GROUP BY asset
        HAVING SUM(units) <> 0
    LOOP
        RAISE EXCEPTION 'unbalanced transaction %: asset % nets to %',
            NEW.transaction_id, bad.asset, bad.net;
    END LOOP;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_transaction_balanced ON postings;
CREATE CONSTRAINT TRIGGER trg_transaction_balanced
    AFTER INSERT ON postings
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_transaction_balanced();

-- ----------------------------------------------------------------------------
-- IMMUTABILITY. Transactions and postings are append-only. Corrections are made
-- by appending a COMPENSATING transaction, never by editing history. We block
-- UPDATE and DELETE at the database so even a mistaken migration or an operator
-- with table access cannot rewrite the past.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'ledger is append-only: % on % is forbidden (use a compensating transaction)',
        TG_OP, TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_transactions_immutable ON transactions;
CREATE TRIGGER trg_transactions_immutable
    BEFORE UPDATE OR DELETE ON transactions
    FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

DROP TRIGGER IF EXISTS trg_postings_immutable ON postings;
CREATE TRIGGER trg_postings_immutable
    BEFORE UPDATE OR DELETE ON postings
    FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ----------------------------------------------------------------------------
-- reservations: the durable two-phase withdrawal state machine. A row moves
-- OPEN -> COMMITTED or OPEN -> RELEASED, and never back. principal + fee are the
-- amounts fenced off from the user wallet. `idempotency_key` is UNIQUE for the
-- same at-least-once reason as transactions.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reservations (
    id                   TEXT PRIMARY KEY,
    idempotency_key      TEXT,
    user_account_id      TEXT NOT NULL REFERENCES accounts (id),
    in_flight_account_id TEXT NOT NULL REFERENCES accounts (id),
    principal_units      NUMERIC(78, 0) NOT NULL,
    fee_units            NUMERIC(78, 0) NOT NULL,
    asset                TEXT NOT NULL,
    scale                INTEGER NOT NULL,
    -- 0=OPEN, 1=COMMITTED, 2=RELEASED (mirrors ledger.ReservationStatus).
    status               SMALLINT NOT NULL CHECK (status BETWEEN 0 AND 2),
    reserve_tx_id        TEXT NOT NULL REFERENCES transactions (id),
    settle_tx_id         TEXT REFERENCES transactions (id),     -- null while OPEN
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_reservations_idempotency_key
    ON reservations (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- Fast lookup of a user's open holds (the "reserved" balance).
CREATE INDEX IF NOT EXISTS ix_reservations_open
    ON reservations (user_account_id)
    WHERE status = 0;

-- ----------------------------------------------------------------------------
-- ledger_outbox: the CDC / transactional-outbox table. Because rows are inserted
-- in the SAME database transaction as the postings, a posting and its event are
-- atomically consistent — there is no window where money moved but the event was
-- lost (or vice versa). A separate relay (Debezium, or a poller) publishes these
-- to Kafka topic `ledger.posting.recorded` for the data lake, then stamps
-- published_at. wal_level=logical (see docker-compose) makes logical replication
-- / Debezium possible.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ledger_outbox (
    id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    aggregate     TEXT NOT NULL,               -- 'posting'
    event_type    TEXT NOT NULL,               -- 'ledger.posting.recorded'
    payload       JSONB NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at  TIMESTAMPTZ                   -- null until the relay ships it
);

-- Emit one outbox event per posting, in the same transaction as the insert.
-- This is the transactional-outbox pattern: exactly-once with respect to the DB
-- commit, at-least-once to Kafka (the relay may retry), which is exactly the
-- delivery contract the rest of Crypto Rails is built on.
CREATE OR REPLACE FUNCTION emit_posting_outbox() RETURNS trigger AS $$
BEGIN
    INSERT INTO ledger_outbox (aggregate, event_type, payload)
    VALUES (
        'posting',
        'ledger.posting.recorded',
        jsonb_build_object(
            'postingId',     NEW.id,
            'transactionId', NEW.transaction_id,
            'accountId',     NEW.account_id,
            'asset',         NEW.asset,
            'units',         NEW.units::text,
            'scale',         NEW.scale,
            'recordedAt',    NEW.created_at
        )
    );
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_posting_outbox ON postings;
CREATE TRIGGER trg_posting_outbox
    AFTER INSERT ON postings
    FOR EACH ROW EXECUTE FUNCTION emit_posting_outbox();

COMMIT;
