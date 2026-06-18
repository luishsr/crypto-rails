package ledger

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/soaresluis/crypto-rails/services/ledger-core/internal/money"
)

// Store is the persistence boundary. It is intentionally tiny: the domain logic
// (balancing, the reservation state machine, idempotency rules) lives in the
// Service, while the Store only has to guarantee ATOMICITY and ISOLATION for the
// handful of writes the ledger performs. That split is what lets the exact same
// Service run on an in-memory map in tests and on PostgreSQL in production.
//
// Every method that writes is responsible for doing so atomically — the reserve
// transaction and the reservation row, for example, must both commit or neither
// does. In MemStore that is a single mutex; in PostgresStore it is one SQL
// transaction (BEGIN…COMMIT).
type Store interface {
	// EnsureAccount creates the account if absent and returns it; if it already
	// exists it returns the stored account unchanged. Idempotent by id.
	EnsureAccount(ctx context.Context, a Account) (Account, error)

	// GetAccount returns the account or ErrAccountNotFound.
	GetAccount(ctx context.Context, id string) (Account, error)

	// Balance returns the net sum of all postings to an account, denominated in
	// the account's own asset/scale. Always derived, never cached.
	Balance(ctx context.Context, accountID string) (money.Money, error)

	// AppendTransaction persists a balanced transaction atomically. It enforces
	// idempotency on IdempotencyKey:
	//   - new key            -> persist, return (stored, replay=false)
	//   - key seen, same     -> return the ORIGINAL transaction, replay=true
	//   - key seen, different -> ErrIdempotencyConflict (fingerprint differs)
	AppendTransaction(ctx context.Context, txn Transaction) (stored Transaction, replay bool, err error)

	// CreateReservation persists the reservation row AND its reserve transaction
	// atomically, idempotent on the reservation's IdempotencyKey.
	CreateReservation(ctx context.Context, r Reservation, reserveTxn Transaction) (Reservation, bool, error)

	// GetReservation returns the reservation or ErrReservationNotFound.
	GetReservation(ctx context.Context, id string) (Reservation, error)

	// SettleReservation flips an OPEN reservation to a terminal state, appending
	// the settlement transaction atomically. It is idempotent on the target
	// state: settling to the state it is already in returns replay=true; settling
	// to the OTHER terminal state returns ErrReservationClosed.
	SettleReservation(ctx context.Context, reservationID string, target ReservationStatus, settleTxn Transaction) (Reservation, bool, error)

	// OpenReservations returns the reservations still OPEN against a user account.
	// Used to report the "reserved" balance.
	OpenReservations(ctx context.Context, userAccountID string) ([]Reservation, error)
}

// ---- shared, store-agnostic helpers ---------------------------------------

// newID produces an opaque, time-ordered, collision-resistant id with a type
// prefix (e.g. "txn_01H...", "rsv_01H..."). It is a lightweight stand-in for a
// ULID: 6 bytes of millisecond timestamp (so ids sort by creation time, which
// keeps the Postgres primary index append-friendly) followed by 10 random bytes.
func newID(prefix string) string {
	var buf [16]byte
	ms := uint64(time.Now().UnixMilli())
	for i := 5; i >= 0; i-- {
		buf[i] = byte(ms)
		ms >>= 8
	}
	_, _ = rand.Read(buf[6:])
	return prefix + "_" + hex.EncodeToString(buf[:])
}

// fingerprint is a stable content hash of the economically-significant parts of
// a transaction. Idempotency must key on MEANING, not on incidental fields like
// the generated id or the wall-clock timestamp, so we hash the reference and the
// (account, amount) of every leg in a canonical, order-independent way.
func fingerprint(reference string, postings []Posting) string {
	parts := make([]string, 0, len(postings))
	for _, p := range postings {
		parts = append(parts, fmt.Sprintf("%s|%s|%s|%d",
			p.AccountID, p.Amount.Asset(), p.Amount.MinorString(), p.Amount.Scale()))
	}
	sort.Strings(parts) // order of legs is not economically significant
	h := sha256.New()
	h.Write([]byte(reference))
	h.Write([]byte{0})
	h.Write([]byte(strings.Join(parts, ";")))
	return hex.EncodeToString(h.Sum(nil))
}
