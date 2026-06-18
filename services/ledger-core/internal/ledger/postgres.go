package ledger

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/soaresluis/crypto-rails/services/ledger-core/internal/money"
)

// PostgresStore is the PRODUCTION persistence implementation. It uses only the
// standard library's database/sql so this repository builds with no network
// access; the concrete driver (pgx) is registered in prod through a build-tagged
// blank import:
//
//	//go:build pgx
//	package ledger
//	import _ "github.com/jackc/pgx/v5/stdlib"
//
// so that sql.Open("pgx", dsn) resolves. The schema these queries target is
// deploy/postgres/init.sql, which also re-asserts the double-entry invariant as
// a deferred constraint trigger — defence in depth behind the application check.
//
// Every multi-statement write runs inside one SQL transaction at the database's
// default isolation; the unique indexes on idempotency keys and the SELECT … FOR
// UPDATE on reservations are what make concurrent callers safe, exactly as the
// mutex does for MemStore.
type PostgresStore struct {
	db *sql.DB
}

var _ Store = (*PostgresStore)(nil)

// NewPostgresStore opens a pool against the DSN. With no pgx driver registered
// (the offline build) sql.Open returns an "unknown driver" error, which main.go
// treats as a signal to fall back to MemStore for local runs.
func NewPostgresStore(dsn string) (*PostgresStore, error) {
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, fmt.Errorf("open postgres: %w", err)
	}
	return &PostgresStore{db: db}, nil
}

func (s *PostgresStore) EnsureAccount(ctx context.Context, a Account) (Account, error) {
	// ON CONFLICT DO NOTHING makes provisioning idempotent and race-free: two
	// nodes provisioning the same treasury account converge to one row.
	const q = `
		INSERT INTO accounts (id, type, owner_id, asset, scale, created_at)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (id) DO NOTHING`
	if _, err := s.db.ExecContext(ctx, q, a.ID, int(a.Type), a.OwnerID, a.Asset, a.Scale, a.CreatedAt); err != nil {
		return Account{}, fmt.Errorf("ensure account: %w", err)
	}
	return s.GetAccount(ctx, a.ID)
}

func (s *PostgresStore) GetAccount(ctx context.Context, id string) (Account, error) {
	const q = `SELECT id, type, owner_id, asset, scale, created_at FROM accounts WHERE id = $1`
	var a Account
	var t int
	err := s.db.QueryRowContext(ctx, q, id).Scan(&a.ID, &t, &a.OwnerID, &a.Asset, &a.Scale, &a.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Account{}, ErrAccountNotFound
	}
	if err != nil {
		return Account{}, fmt.Errorf("get account: %w", err)
	}
	a.Type = AccountType(t)
	return a, nil
}

func (s *PostgresStore) Balance(ctx context.Context, accountID string) (money.Money, error) {
	acct, err := s.GetAccount(ctx, accountID)
	if err != nil {
		return money.Money{}, err
	}
	// Balances are always derived: a single SUM over the immutable journal. The
	// account row holds no cached balance that could ever disagree with history.
	const q = `SELECT COALESCE(SUM(units), 0)::text FROM postings WHERE account_id = $1`
	var minor string
	if err := s.db.QueryRowContext(ctx, q, accountID).Scan(&minor); err != nil {
		return money.Money{}, fmt.Errorf("balance: %w", err)
	}
	return money.Parse(acct.Asset, acct.Scale, minor)
}

func (s *PostgresStore) AppendTransaction(ctx context.Context, txn Transaction) (Transaction, bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Transaction{}, false, fmt.Errorf("begin: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // no-op after a successful Commit

	if existing, replay, err := lookupByKey(ctx, tx, txn); err != nil {
		return Transaction{}, false, err
	} else if replay {
		return existing, true, nil
	}
	if err := insertTxn(ctx, tx, txn); err != nil {
		return Transaction{}, false, err
	}
	if err := tx.Commit(); err != nil {
		return Transaction{}, false, fmt.Errorf("commit: %w", err)
	}
	return txn, false, nil
}

// lookupByKey resolves an idempotency key inside an open tx. A matching key with
// a different fingerprint is a conflict; a matching key with the same
// fingerprint is a benign replay we echo back.
func lookupByKey(ctx context.Context, tx *sql.Tx, txn Transaction) (Transaction, bool, error) {
	if txn.IdempotencyKey == "" {
		return Transaction{}, false, nil
	}
	const q = `SELECT id, fingerprint FROM transactions WHERE idempotency_key = $1`
	var existing Transaction
	err := tx.QueryRowContext(ctx, q, txn.IdempotencyKey).Scan(&existing.ID, &existing.Fingerprint)
	if errors.Is(err, sql.ErrNoRows) {
		return Transaction{}, false, nil
	}
	if err != nil {
		return Transaction{}, false, fmt.Errorf("idempotency lookup: %w", err)
	}
	if existing.Fingerprint != txn.Fingerprint {
		return Transaction{}, false, ErrIdempotencyConflict
	}
	return existing, true, nil
}

// insertTxn writes one transaction and its postings inside an open tx. The
// per-asset balance check is re-asserted by a deferred constraint trigger on
// COMMIT (see init.sql), so even a buggy caller cannot persist an unbalanced
// transaction.
func insertTxn(ctx context.Context, tx *sql.Tx, txn Transaction) error {
	meta, err := json.Marshal(txn.Metadata)
	if err != nil {
		return fmt.Errorf("marshal metadata: %w", err)
	}
	const insTxn = `
		INSERT INTO transactions (id, idempotency_key, reference, fingerprint, metadata, posted_at)
		VALUES ($1, NULLIF($2, ''), $3, $4, $5, $6)`
	if _, err := tx.ExecContext(ctx, insTxn,
		txn.ID, txn.IdempotencyKey, txn.Reference, txn.Fingerprint, meta, txn.PostedAt); err != nil {
		return fmt.Errorf("insert transaction: %w", err)
	}
	const insPosting = `
		INSERT INTO postings (id, transaction_id, account_id, asset, units, scale, created_at)
		VALUES ($1, $2, $3, $4, $5::numeric, $6, $7)`
	for _, p := range txn.Postings {
		if _, err := tx.ExecContext(ctx, insPosting,
			newID("post"), txn.ID, p.AccountID,
			p.Amount.Asset(), p.Amount.MinorString(), p.Amount.Scale(), txn.PostedAt); err != nil {
			return fmt.Errorf("insert posting: %w", err)
		}
	}
	return nil
}

func (s *PostgresStore) CreateReservation(ctx context.Context, r Reservation, reserveTxn Transaction) (Reservation, bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Reservation{}, false, fmt.Errorf("begin: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck

	if r.IdempotencyKey != "" {
		const q = `SELECT id FROM reservations WHERE idempotency_key = $1`
		var existingID string
		err := tx.QueryRowContext(ctx, q, r.IdempotencyKey).Scan(&existingID)
		if err == nil {
			existing, gerr := getReservationTx(ctx, tx, existingID)
			if gerr != nil {
				return Reservation{}, false, gerr
			}
			return existing, true, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return Reservation{}, false, fmt.Errorf("reservation idempotency lookup: %w", err)
		}
	}

	if err := insertTxn(ctx, tx, reserveTxn); err != nil {
		return Reservation{}, false, err
	}
	r.ReserveTxID = reserveTxn.ID

	const insRsv = `
		INSERT INTO reservations
			(id, idempotency_key, user_account_id, in_flight_account_id,
			 principal_units, fee_units, asset, scale, status, reserve_tx_id, created_at, updated_at)
		VALUES ($1, NULLIF($2,''), $3, $4, $5::numeric, $6::numeric, $7, $8, $9, $10, $11, $12)`
	if _, err := tx.ExecContext(ctx, insRsv,
		r.ID, r.IdempotencyKey, r.UserAccountID, r.InFlightAccountID,
		r.Principal.MinorString(), r.MaxFee.MinorString(), r.Principal.Asset(), r.Principal.Scale(),
		int(r.Status), r.ReserveTxID, r.CreatedAt, r.UpdatedAt); err != nil {
		return Reservation{}, false, fmt.Errorf("insert reservation: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return Reservation{}, false, fmt.Errorf("commit: %w", err)
	}
	return r, false, nil
}

func (s *PostgresStore) GetReservation(ctx context.Context, id string) (Reservation, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return Reservation{}, fmt.Errorf("begin: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck
	return getReservationTx(ctx, tx, id)
}

func getReservationTx(ctx context.Context, tx *sql.Tx, id string) (Reservation, error) {
	const q = `
		SELECT id, COALESCE(idempotency_key,''), user_account_id, in_flight_account_id,
		       principal_units::text, fee_units::text, asset, scale, status,
		       COALESCE(reserve_tx_id,''), COALESCE(settle_tx_id,''), created_at, updated_at
		FROM reservations WHERE id = $1`
	var (
		r                     Reservation
		principal, fee, asset string
		scale                 uint32
		status                int
	)
	err := tx.QueryRowContext(ctx, q, id).Scan(
		&r.ID, &r.IdempotencyKey, &r.UserAccountID, &r.InFlightAccountID,
		&principal, &fee, &asset, &scale, &status,
		&r.ReserveTxID, &r.SettleTxID, &r.CreatedAt, &r.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Reservation{}, ErrReservationNotFound
	}
	if err != nil {
		return Reservation{}, fmt.Errorf("get reservation: %w", err)
	}
	if r.Principal, err = money.Parse(asset, scale, principal); err != nil {
		return Reservation{}, err
	}
	if r.MaxFee, err = money.Parse(asset, scale, fee); err != nil {
		return Reservation{}, err
	}
	r.Status = ReservationStatus(status)
	return r, nil
}

func (s *PostgresStore) SettleReservation(ctx context.Context, reservationID string, target ReservationStatus, settleTxn Transaction) (Reservation, bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Reservation{}, false, fmt.Errorf("begin: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck

	// FOR UPDATE serialises concurrent commit/release on the same reservation:
	// the second caller blocks until the first commits, then observes the new
	// status and takes the idempotent-replay branch.
	const lockQ = `SELECT status, COALESCE(settle_tx_id,'') FROM reservations WHERE id = $1 FOR UPDATE`
	var status int
	var settleID string
	err = tx.QueryRowContext(ctx, lockQ, reservationID).Scan(&status, &settleID)
	if errors.Is(err, sql.ErrNoRows) {
		return Reservation{}, false, ErrReservationNotFound
	}
	if err != nil {
		return Reservation{}, false, fmt.Errorf("lock reservation: %w", err)
	}

	if ReservationStatus(status) == target {
		full, gerr := getReservationTx(ctx, tx, reservationID)
		return full, true, gerr
	}
	if ReservationStatus(status) != ReservationOpen {
		return Reservation{}, false, ErrReservationClosed
	}

	if err := insertTxn(ctx, tx, settleTxn); err != nil {
		return Reservation{}, false, err
	}
	const upd = `UPDATE reservations SET status = $1, settle_tx_id = $2, updated_at = $3 WHERE id = $4`
	if _, err := tx.ExecContext(ctx, upd, int(target), settleTxn.ID, settleTxn.PostedAt, reservationID); err != nil {
		return Reservation{}, false, fmt.Errorf("update reservation: %w", err)
	}
	full, gerr := getReservationTx(ctx, tx, reservationID)
	if gerr != nil {
		return Reservation{}, false, gerr
	}
	if err := tx.Commit(); err != nil {
		return Reservation{}, false, fmt.Errorf("commit: %w", err)
	}
	return full, false, nil
}

func (s *PostgresStore) OpenReservations(ctx context.Context, userAccountID string) ([]Reservation, error) {
	const q = `SELECT id FROM reservations WHERE user_account_id = $1 AND status = $2`
	rows, err := s.db.QueryContext(ctx, q, userAccountID, int(ReservationOpen))
	if err != nil {
		return nil, fmt.Errorf("open reservations: %w", err)
	}
	defer rows.Close()

	var out []Reservation
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, id := range ids {
		r, err := s.GetReservation(ctx, id)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, nil
}
