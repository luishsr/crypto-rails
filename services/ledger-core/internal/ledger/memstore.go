package ledger

import (
	"context"
	"sync"

	"github.com/soaresluis/crypto-rails/services/ledger-core/internal/money"
)

// MemStore is an in-memory Store used by the test suite and the local single-
// binary run. It is NOT a toy: it upholds exactly the same guarantees the
// Postgres store does — atomic multi-row writes, idempotency, and append-only
// postings — using one mutex as the serialization point.
//
// A single coarse mutex is the right call here. The ledger's writes are short
// and the correctness bar is absolute; a global lock makes every operation
// trivially linearizable, which is the in-memory equivalent of Postgres running
// these transactions at SERIALIZABLE isolation. Throughput is a production
// concern answered by Postgres + connection pooling, not by this struct.
type MemStore struct {
	mu sync.Mutex

	accounts     map[string]Account
	transactions map[string]Transaction // by transaction id
	txnByKey     map[string]string      // idempotency key -> transaction id
	postings     []Posting              // append-only journal
	reservations map[string]Reservation // by reservation id
	rsvByKey     map[string]string      // idempotency key -> reservation id
}

// NewMemStore returns an empty, ready-to-use in-memory store.
func NewMemStore() *MemStore {
	return &MemStore{
		accounts:     map[string]Account{},
		transactions: map[string]Transaction{},
		txnByKey:     map[string]string{},
		reservations: map[string]Reservation{},
		rsvByKey:     map[string]string{},
	}
}

// compile-time assertion that MemStore satisfies the Store contract.
var _ Store = (*MemStore)(nil)

func (s *MemStore) EnsureAccount(_ context.Context, a Account) (Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if existing, ok := s.accounts[a.ID]; ok {
		return existing, nil
	}
	s.accounts[a.ID] = a
	return a, nil
}

func (s *MemStore) GetAccount(_ context.Context, id string) (Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	a, ok := s.accounts[id]
	if !ok {
		return Account{}, ErrAccountNotFound
	}
	return a, nil
}

func (s *MemStore) Balance(_ context.Context, accountID string) (money.Money, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.balanceLocked(accountID)
}

// balanceLocked sums the journal for one account. Callers must hold s.mu.
func (s *MemStore) balanceLocked(accountID string) (money.Money, error) {
	a, ok := s.accounts[accountID]
	if !ok {
		return money.Money{}, ErrAccountNotFound
	}
	sum := money.Zero(a.Asset, a.Scale)
	for _, p := range s.postings {
		if p.AccountID != accountID {
			continue
		}
		next, err := sum.Add(p.Amount)
		if err != nil {
			return money.Money{}, err
		}
		sum = next
	}
	return sum, nil
}

func (s *MemStore) AppendTransaction(_ context.Context, txn Transaction) (Transaction, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.appendTxnLocked(txn)
}

// appendTxnLocked is the single write primitive every persistence path funnels
// through. Callers must hold s.mu. It implements the idempotency rule and the
// append-only journal in one place.
func (s *MemStore) appendTxnLocked(txn Transaction) (Transaction, bool, error) {
	if txn.IdempotencyKey != "" {
		if existingID, ok := s.txnByKey[txn.IdempotencyKey]; ok {
			existing := s.transactions[existingID]
			// Same key, different economics -> reject loudly rather than hide it.
			if existing.Fingerprint != txn.Fingerprint {
				return Transaction{}, false, ErrIdempotencyConflict
			}
			return existing, true, nil
		}
	}
	// Verify every referenced account exists before mutating anything, so a bad
	// posting can never leave a half-written journal.
	for _, p := range txn.Postings {
		if _, ok := s.accounts[p.AccountID]; !ok {
			return Transaction{}, false, ErrAccountNotFound
		}
	}
	s.transactions[txn.ID] = txn
	if txn.IdempotencyKey != "" {
		s.txnByKey[txn.IdempotencyKey] = txn.ID
	}
	// Append-only: we only ever grow the journal slice.
	s.postings = append(s.postings, txn.Postings...)
	return txn, false, nil
}

func (s *MemStore) CreateReservation(_ context.Context, r Reservation, reserveTxn Transaction) (Reservation, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if r.IdempotencyKey != "" {
		if existingID, ok := s.rsvByKey[r.IdempotencyKey]; ok {
			return s.reservations[existingID], true, nil
		}
	}
	// Persist the reserve transaction and the reservation row together. If the
	// transaction is rejected (e.g. unknown account) the reservation is not
	// written — this is the atomic coupling the interface promises.
	storedTxn, _, err := s.appendTxnLocked(reserveTxn)
	if err != nil {
		return Reservation{}, false, err
	}
	r.ReserveTxID = storedTxn.ID
	s.reservations[r.ID] = r
	if r.IdempotencyKey != "" {
		s.rsvByKey[r.IdempotencyKey] = r.ID
	}
	return r, false, nil
}

func (s *MemStore) GetReservation(_ context.Context, id string) (Reservation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.reservations[id]
	if !ok {
		return Reservation{}, ErrReservationNotFound
	}
	return r, nil
}

func (s *MemStore) SettleReservation(_ context.Context, reservationID string, target ReservationStatus, settleTxn Transaction) (Reservation, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	r, ok := s.reservations[reservationID]
	if !ok {
		return Reservation{}, false, ErrReservationNotFound
	}
	// Idempotent terminal transitions: a duplicate commit/release for a
	// reservation already in that exact state is a benign at-least-once replay.
	if r.Status == target {
		return r, true, nil
	}
	// Any other already-terminal state is a genuine conflict (e.g. committing a
	// reservation that was released).
	if r.Status != ReservationOpen {
		return Reservation{}, false, ErrReservationClosed
	}
	storedTxn, _, err := s.appendTxnLocked(settleTxn)
	if err != nil {
		return Reservation{}, false, err
	}
	r.Status = target
	r.SettleTxID = storedTxn.ID
	r.UpdatedAt = settleTxn.PostedAt
	s.reservations[reservationID] = r
	return r, false, nil
}

func (s *MemStore) OpenReservations(_ context.Context, userAccountID string) ([]Reservation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Reservation
	for _, r := range s.reservations {
		if r.UserAccountID == userAccountID && r.Status == ReservationOpen {
			out = append(out, r)
		}
	}
	return out, nil
}
