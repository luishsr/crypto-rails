package ledger

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/soaresluis/crypto-rails/services/ledger-core/internal/money"
)

// usd builds a USD amount in cents.
func usd(cents int64) money.Money { return money.FromMinorInt64("USD", 2, cents) }

// newFixture spins up a service on a fresh MemStore plus a funded user wallet.
// It seeds the wallet by posting a balanced "genesis" transaction from a
// treasury suspense account, mirroring how a real deposit credits a user.
func newFixture(t *testing.T, openingCents int64) (*Service, string) {
	t.Helper()
	store := NewMemStore()
	svc := NewService(store)
	ctx := context.Background()

	user, err := svc.ProvisionUserAccount(ctx, "cust-1", "USD", 2)
	if err != nil {
		t.Fatalf("provision user: %v", err)
	}
	// A funding source: a suspense/treasury account we debit to seed the user.
	src, err := svc.ensureSystem(ctx, AccountTypeSuspense, "USD", 2)
	if err != nil {
		t.Fatalf("ensure suspense: %v", err)
	}
	if openingCents > 0 {
		_, err = svc.PostTransaction(ctx, PostTransactionCmd{
			IdempotencyKey: "genesis:cust-1",
			Reference:      "opening-balance",
			Postings: []Posting{
				{AccountID: src.ID, Amount: usd(-openingCents)},
				{AccountID: user.ID, Amount: usd(openingCents)},
			},
		})
		if err != nil {
			t.Fatalf("seed balance: %v", err)
		}
	}
	return svc, user.ID
}

func mustBalance(t *testing.T, svc *Service, accountID string) BalanceResult {
	t.Helper()
	b, err := svc.GetBalance(context.Background(), accountID)
	if err != nil {
		t.Fatalf("GetBalance(%s): %v", accountID, err)
	}
	return b
}

// TestDoubleEntryRejectsUnbalanced is the cornerstone invariant: a transaction
// whose legs do not net to zero per asset must be refused.
func TestDoubleEntryRejectsUnbalanced(t *testing.T) {
	svc, user := newFixture(t, 10_000)
	src := systemAccountID(AccountTypeSuspense, "USD")

	_, err := svc.PostTransaction(context.Background(), PostTransactionCmd{
		Reference: "unbalanced",
		Postings: []Posting{
			{AccountID: src, Amount: usd(-100)},
			{AccountID: user, Amount: usd(99)}, // 1 cent vanishes
		},
	})
	if !errors.Is(err, ErrUnbalanced) {
		t.Fatalf("want ErrUnbalanced, got %v", err)
	}
}

// TestUnbalancedAcrossAssets ensures balancing is enforced PER ASSET, not on a
// meaningless cross-asset total.
func TestUnbalancedAcrossAssets(t *testing.T) {
	store := NewMemStore()
	svc := NewService(store)
	ctx := context.Background()
	usdAcc, _ := svc.ProvisionUserAccount(ctx, "c", "USD", 2)
	btcAcc, _ := svc.ProvisionUserAccount(ctx, "c", "BTC", 8)
	usdSrc, _ := svc.ensureSystem(ctx, AccountTypeSuspense, "USD", 2)
	btcSrc, _ := svc.ensureSystem(ctx, AccountTypeSuspense, "BTC", 8)

	// USD legs balance; BTC legs do not. Must be rejected.
	_, err := svc.PostTransaction(ctx, PostTransactionCmd{
		Reference: "mixed",
		Postings: []Posting{
			{AccountID: usdSrc.ID, Amount: usd(-100)},
			{AccountID: usdAcc.ID, Amount: usd(100)},
			{AccountID: btcSrc.ID, Amount: money.FromMinorInt64("BTC", 8, -5)},
			{AccountID: btcAcc.ID, Amount: money.FromMinorInt64("BTC", 8, 4)},
		},
	})
	if !errors.Is(err, ErrUnbalanced) {
		t.Fatalf("want ErrUnbalanced for per-asset imbalance, got %v", err)
	}
}

// TestIdempotentReplay proves the same idempotency key never double-posts and
// returns the original transaction id.
func TestIdempotentReplay(t *testing.T) {
	svc, user := newFixture(t, 0)
	src := systemAccountID(AccountTypeSuspense, "USD")
	cmd := PostTransactionCmd{
		IdempotencyKey: "deposit:0xabc:log3",
		Reference:      "deposit",
		Postings: []Posting{
			{AccountID: src, Amount: usd(-500)},
			{AccountID: user, Amount: usd(500)},
		},
	}
	first, err := svc.PostTransaction(context.Background(), cmd)
	if err != nil {
		t.Fatal(err)
	}
	if first.IdempotentReplay {
		t.Fatal("first post should not be a replay")
	}
	second, err := svc.PostTransaction(context.Background(), cmd)
	if err != nil {
		t.Fatal(err)
	}
	if !second.IdempotentReplay {
		t.Fatal("second post with same key must be a replay")
	}
	if first.TransactionID != second.TransactionID {
		t.Fatalf("replay returned a different txn id: %s vs %s", first.TransactionID, second.TransactionID)
	}
	// And the balance moved exactly once.
	if got := mustBalance(t, svc, user).Available; !got.Equal(usd(500)) {
		t.Fatalf("balance double-counted: got %s", got.String())
	}
}

// TestIdempotencyConflict proves key reuse with a different payload is rejected
// rather than silently masked.
func TestIdempotencyConflict(t *testing.T) {
	svc, user := newFixture(t, 0)
	src := systemAccountID(AccountTypeSuspense, "USD")
	base := PostTransactionCmd{
		IdempotencyKey: "k1",
		Reference:      "deposit",
		Postings: []Posting{
			{AccountID: src, Amount: usd(-500)},
			{AccountID: user, Amount: usd(500)},
		},
	}
	if _, err := svc.PostTransaction(context.Background(), base); err != nil {
		t.Fatal(err)
	}
	conflict := base
	conflict.Postings = []Posting{
		{AccountID: src, Amount: usd(-999)},
		{AccountID: user, Amount: usd(999)},
	}
	if _, err := svc.PostTransaction(context.Background(), conflict); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("want ErrIdempotencyConflict, got %v", err)
	}
}

// TestReserveCommitConservesValue runs the happy-path withdrawal end to end and
// asserts that value is conserved across every account at every step.
func TestReserveCommitConservesValue(t *testing.T) {
	ctx := context.Background()
	svc, user := newFixture(t, 10_000) // $100.00

	res, err := svc.Reserve(ctx, ReserveCmd{
		IdempotencyKey: "wd-1",
		UserAccountID:  user,
		Amount:         usd(8_000), // withdraw $80
		MaxNetworkFee:  usd(500),   // reserve up to $5 gas
	})
	if err != nil {
		t.Fatalf("reserve: %v", err)
	}

	// After reserve: available drops by principal+maxFee; reserved shows it.
	b := mustBalance(t, svc, user)
	if !b.Available.Equal(usd(1_500)) { // 10000 - 8500
		t.Fatalf("available after reserve = %s, want 15.00 USD", b.Available.String())
	}
	if !b.Reserved.Equal(usd(8_500)) {
		t.Fatalf("reserved after reserve = %s, want 85.00 USD", b.Reserved.String())
	}

	// Commit with actual gas of $3 -> $2 refund.
	if _, err := svc.CommitReservation(ctx, CommitCmd{
		ReservationID:       res.ReservationID,
		ActualNetworkFee:    usd(300),
		SettlementReference: "0xdeadbeef",
	}); err != nil {
		t.Fatalf("commit: %v", err)
	}

	b = mustBalance(t, svc, user)
	// available = 1500 + 200 refund = 1700; nothing reserved anymore.
	if !b.Available.Equal(usd(1_700)) {
		t.Fatalf("available after commit = %s, want 17.00 USD", b.Available.String())
	}
	if !b.Reserved.IsZero() {
		t.Fatalf("reserved after commit = %s, want 0", b.Reserved.String())
	}

	// Conservation: sum of EVERY account must be zero (closed double-entry).
	assertSystemZeroSum(t, svc.store.(*MemStore))

	// And the destinations received exactly what they should:
	hot := systemAccountID(AccountTypeOmnibusHot, "USD")
	netfee := systemAccountID(AccountTypeNetworkFee, "USD")
	inflight := systemAccountID(AccountTypeInFlight, "USD")
	if got, _ := svc.store.Balance(ctx, hot); !got.Equal(usd(8_000)) {
		t.Fatalf("hot custody = %s, want 80.00 USD", got.String())
	}
	if got, _ := svc.store.Balance(ctx, netfee); !got.Equal(usd(300)) {
		t.Fatalf("network fee = %s, want 3.00 USD", got.String())
	}
	if got, _ := svc.store.Balance(ctx, inflight); !got.IsZero() {
		t.Fatalf("in-flight after commit = %s, want 0", got.String())
	}
}

// TestReserveReleaseRefunds proves a released reservation returns the FULL held
// amount to the user and conserves value.
func TestReserveReleaseRefunds(t *testing.T) {
	ctx := context.Background()
	svc, user := newFixture(t, 10_000)

	res, err := svc.Reserve(ctx, ReserveCmd{
		IdempotencyKey: "wd-2",
		UserAccountID:  user,
		Amount:         usd(8_000),
		MaxNetworkFee:  usd(500),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ReleaseReservation(ctx, ReleaseCmd{ReservationID: res.ReservationID, Reason: "tx dropped"}); err != nil {
		t.Fatalf("release: %v", err)
	}

	b := mustBalance(t, svc, user)
	if !b.Available.Equal(usd(10_000)) {
		t.Fatalf("available after release = %s, want full 100.00 USD back", b.Available.String())
	}
	if !b.Reserved.IsZero() {
		t.Fatalf("reserved after release = %s, want 0", b.Reserved.String())
	}
	assertSystemZeroSum(t, svc.store.(*MemStore))
}

// TestReserveInsufficientFunds proves a user wallet cannot be overdrawn.
func TestReserveInsufficientFunds(t *testing.T) {
	svc, user := newFixture(t, 1_000) // only $10
	_, err := svc.Reserve(context.Background(), ReserveCmd{
		IdempotencyKey: "wd-3",
		UserAccountID:  user,
		Amount:         usd(2_000),
		MaxNetworkFee:  usd(0),
	})
	if !errors.Is(err, ErrInsufficientFunds) {
		t.Fatalf("want ErrInsufficientFunds, got %v", err)
	}
}

// TestCommitFeeExceedsReserved proves the fee fence holds.
func TestCommitFeeExceedsReserved(t *testing.T) {
	ctx := context.Background()
	svc, user := newFixture(t, 10_000)
	res, _ := svc.Reserve(ctx, ReserveCmd{
		IdempotencyKey: "wd-4", UserAccountID: user, Amount: usd(8_000), MaxNetworkFee: usd(500),
	})
	_, err := svc.CommitReservation(ctx, CommitCmd{
		ReservationID: res.ReservationID, ActualNetworkFee: usd(600), SettlementReference: "0x",
	})
	if !errors.Is(err, ErrFeeExceedsReserved) {
		t.Fatalf("want ErrFeeExceedsReserved, got %v", err)
	}
}

// TestReserveIdempotentReplay proves a duplicated Reserve (at-least-once Kafka
// redelivery) yields the SAME reservation and only holds funds once.
func TestReserveIdempotentReplay(t *testing.T) {
	ctx := context.Background()
	svc, user := newFixture(t, 10_000)
	cmd := ReserveCmd{IdempotencyKey: "wd-5", UserAccountID: user, Amount: usd(3_000), MaxNetworkFee: usd(200)}
	a, err := svc.Reserve(ctx, cmd)
	if err != nil {
		t.Fatal(err)
	}
	b, err := svc.Reserve(ctx, cmd)
	if err != nil {
		t.Fatal(err)
	}
	if a.ReservationID != b.ReservationID {
		t.Fatalf("replayed reserve made a new reservation: %s vs %s", a.ReservationID, b.ReservationID)
	}
	if bal := mustBalance(t, svc, user); !bal.Reserved.Equal(usd(3_200)) {
		t.Fatalf("reserved held twice: %s", bal.Reserved.String())
	}
}

// TestCommitThenReleaseConflict proves the state machine refuses an illegal
// transition (release after commit) while treating a duplicate commit as a
// replay.
func TestCommitThenReleaseConflict(t *testing.T) {
	ctx := context.Background()
	svc, user := newFixture(t, 10_000)
	res, _ := svc.Reserve(ctx, ReserveCmd{
		IdempotencyKey: "wd-6", UserAccountID: user, Amount: usd(1_000), MaxNetworkFee: usd(100),
	})
	c1, err := svc.CommitReservation(ctx, CommitCmd{ReservationID: res.ReservationID, ActualNetworkFee: usd(50)})
	if err != nil {
		t.Fatal(err)
	}
	// Duplicate commit -> idempotent replay, same txn id.
	c2, err := svc.CommitReservation(ctx, CommitCmd{ReservationID: res.ReservationID, ActualNetworkFee: usd(50)})
	if err != nil {
		t.Fatal(err)
	}
	if c1.TransactionID != c2.TransactionID {
		t.Fatalf("duplicate commit not idempotent: %s vs %s", c1.TransactionID, c2.TransactionID)
	}
	// Release after commit -> conflict.
	if _, err := svc.ReleaseReservation(ctx, ReleaseCmd{ReservationID: res.ReservationID}); !errors.Is(err, ErrReservationClosed) {
		t.Fatalf("want ErrReservationClosed, got %v", err)
	}
}

// TestConcurrentPostsAreSafe hammers the same idempotency key from many
// goroutines and asserts the balance moves exactly once — proving the store's
// serialization holds under contention.
func TestConcurrentPostsAreSafe(t *testing.T) {
	svc, user := newFixture(t, 0)
	src := systemAccountID(AccountTypeSuspense, "USD")
	cmd := PostTransactionCmd{
		IdempotencyKey: "race-key",
		Reference:      "concurrent-deposit",
		Postings: []Posting{
			{AccountID: src, Amount: usd(-1_000)},
			{AccountID: user, Amount: usd(1_000)},
		},
	}

	const n = 64
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := svc.PostTransaction(context.Background(), cmd); err != nil {
				errs <- err
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent post error: %v", err)
	}
	if got := mustBalance(t, svc, user).Available; !got.Equal(usd(1_000)) {
		t.Fatalf("idempotency broke under concurrency: balance = %s, want 10.00 USD", got.String())
	}
}

// TestConcurrentDistinctPostsConserveValue fires many DIFFERENT balanced
// transactions concurrently and checks the closed-system sum stays zero.
func TestConcurrentDistinctPostsConserveValue(t *testing.T) {
	svc, user := newFixture(t, 0)
	src := systemAccountID(AccountTypeSuspense, "USD")

	const n = 100
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = svc.PostTransaction(context.Background(), PostTransactionCmd{
				IdempotencyKey: "dep-" + itoa(i),
				Reference:      "deposit",
				Postings: []Posting{
					{AccountID: src, Amount: usd(-100)},
					{AccountID: user, Amount: usd(100)},
				},
			})
		}()
	}
	wg.Wait()
	if got := mustBalance(t, svc, user).Available; !got.Equal(usd(100 * n)) {
		t.Fatalf("lost posts under concurrency: balance = %s", got.String())
	}
	assertSystemZeroSum(t, svc.store.(*MemStore))
}

// assertSystemZeroSum checks the fundamental conservation law: across the whole
// ledger, every asset's postings sum to exactly zero. If this ever fails, value
// was created or destroyed.
func assertSystemZeroSum(t *testing.T, store *MemStore) {
	t.Helper()
	sums := map[string]*money.Money{}
	store.mu.Lock()
	postings := append([]Posting(nil), store.postings...)
	store.mu.Unlock()
	for _, p := range postings {
		cur, ok := sums[p.Amount.Asset()]
		if !ok {
			z := money.Zero(p.Amount.Asset(), p.Amount.Scale())
			cur = &z
		}
		next, err := cur.Add(p.Amount)
		if err != nil {
			t.Fatalf("sum: %v", err)
		}
		sums[p.Amount.Asset()] = &next
	}
	for asset, sum := range sums {
		if !sum.IsZero() {
			t.Fatalf("conservation violated for %s: net %s", asset, sum.MinorString())
		}
	}
}

// itoa avoids importing strconv just for the concurrency test labels.
func itoa(i int) string {
	if i == 0 {
		return "0"
	}
	var b [20]byte
	pos := len(b)
	for i > 0 {
		pos--
		b[pos] = byte('0' + i%10)
		i /= 10
	}
	return string(b[pos:])
}
