package ledger

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/soaresluis/crypto-rails/services/ledger-core/internal/money"
)

// Service is the heart of ledger-core: the double-entry rules, the idempotency
// guarantees, and the two-phase reservation state machine. It is transport- and
// storage-agnostic — gRPC (prod) and the HTTP/JSON gateway (this offline build)
// both call these methods, and it runs identically on MemStore or PostgresStore.
type Service struct {
	store Store
	now   func() time.Time
}

// Option configures a Service.
type Option func(*Service)

// WithClock injects a deterministic clock for tests.
func WithClock(now func() time.Time) Option {
	return func(s *Service) { s.now = now }
}

// NewService wires the domain to a Store.
func NewService(store Store, opts ...Option) *Service {
	s := &Service{store: store, now: time.Now}
	for _, o := range opts {
		o(s)
	}
	return s
}

// ---- account provisioning --------------------------------------------------

// ProvisionUserAccount creates a customer's spendable wallet for one asset. In
// production this is driven by the onboarding/wallet service; it is exposed here
// so the local run and the tests can establish the user accounts the proto API
// assumes already exist (the proto has no CreateAccount — accounts are an
// out-of-band concern).
func (s *Service) ProvisionUserAccount(ctx context.Context, ownerID, asset string, scale uint32) (Account, error) {
	a := Account{
		// Deterministic id "acct:<owner>:<asset>" so provisioning is idempotent and
		// callers (orchestrator, wallet) can address the account WITHOUT a lookup
		// table — the same property the sys:/pending: companions rely on. This is
		// the convention the crypto-orchestrator's AccountResolver derives.
		ID:        userAccountID(ownerID, asset),
		Type:      AccountTypeUserWallet,
		OwnerID:   ownerID,
		Asset:     asset,
		Scale:     scale,
		CreatedAt: s.now().UTC(),
	}
	return s.store.EnsureAccount(ctx, a)
}

// userAccountID is the deterministic id of a customer's spendable wallet for one
// asset, e.g. "acct:user_01:ETH".
func userAccountID(ownerID, asset string) string {
	return fmt.Sprintf("acct:%s:%s", ownerID, asset)
}

// systemAccountID returns the deterministic id of a treasury/system account for
// an asset, e.g. "sys:HOT:ETH". Determinism lets every node resolve the same
// pooled account without a lookup table or coordination.
func systemAccountID(t AccountType, asset string) string {
	return fmt.Sprintf("sys:%s:%s", t.short(), asset)
}

// ensureSystem lazily provisions a treasury-owned system account (hot, in-flight,
// network-fee, …). These are well-defined by their type, so unlike user wallets
// the ledger may safely create them on demand.
func (s *Service) ensureSystem(ctx context.Context, t AccountType, asset string, scale uint32) (Account, error) {
	return s.store.EnsureAccount(ctx, Account{
		ID:        systemAccountID(t, asset),
		Type:      t,
		OwnerID:   "TREASURY",
		Asset:     asset,
		Scale:     scale,
		CreatedAt: s.now().UTC(),
	})
}

// ---- PostTransaction: the one and only write path --------------------------

// PostTransactionCmd is the decoded PostTransactionRequest.
type PostTransactionCmd struct {
	IdempotencyKey string
	Reference      string
	Postings       []Posting
	Metadata       map[string]string
}

// PostResult is the decoded PostTransactionResponse.
type PostResult struct {
	TransactionID    string
	IdempotentReplay bool
	PostedAt         time.Time
}

// PostTransaction atomically records a balanced, idempotent multi-leg posting.
// This is the funnel through which ALL value movement flows; Reserve/Commit/
// Release are just higher-level orchestrations that ultimately post here.
func (s *Service) PostTransaction(ctx context.Context, cmd PostTransactionCmd) (PostResult, error) {
	if len(cmd.Postings) == 0 {
		return PostResult{}, ErrNoPostings
	}
	if err := s.ensureReferencedSystemAccounts(ctx, cmd.Postings); err != nil {
		return PostResult{}, err
	}
	if err := s.validatePostings(ctx, cmd.Postings); err != nil {
		return PostResult{}, err
	}
	txn := Transaction{
		ID:             newID("txn"),
		IdempotencyKey: cmd.IdempotencyKey,
		Reference:      cmd.Reference,
		Postings:       cmd.Postings,
		Metadata:       cmd.Metadata,
		PostedAt:       s.now().UTC(),
		Fingerprint:    fingerprint(cmd.Reference, cmd.Postings),
	}
	stored, replay, err := s.store.AppendTransaction(ctx, txn)
	if err != nil {
		return PostResult{}, fmt.Errorf("post transaction: %w", err)
	}
	return PostResult{
		TransactionID:    stored.ID,
		IdempotentReplay: replay,
		PostedAt:         stored.PostedAt,
	}, nil
}

// validatePostings enforces the two non-negotiable invariants of double-entry:
//  1. every posting targets an existing account whose asset/scale match the leg;
//  2. the legs net to exactly zero for every asset touched.
//
// (2) is the conservation law of accounting: value is never created or
// destroyed, only moved. We check it in the application AND again in Postgres
// (a deferred constraint trigger) — belt and suspenders, because this invariant
// is the difference between a ledger and a spreadsheet.
func (s *Service) validatePostings(ctx context.Context, postings []Posting) error {
	sums := map[string]money.Money{}
	for _, p := range postings {
		acct, err := s.store.GetAccount(ctx, p.AccountID)
		if err != nil {
			return fmt.Errorf("posting account %q: %w", p.AccountID, err)
		}
		if acct.Asset != p.Amount.Asset() || acct.Scale != p.Amount.Scale() {
			return fmt.Errorf("%w: account %s is %s(scale %d), posting is %s(scale %d)",
				ErrAssetMismatch, acct.ID, acct.Asset, acct.Scale, p.Amount.Asset(), p.Amount.Scale())
		}
		cur, ok := sums[p.Amount.Asset()]
		if !ok {
			cur = money.Zero(p.Amount.Asset(), p.Amount.Scale())
		}
		next, err := cur.Add(p.Amount)
		if err != nil {
			return err
		}
		sums[p.Amount.Asset()] = next
	}
	for asset, sum := range sums {
		if !sum.IsZero() {
			return fmt.Errorf("%w: asset %s nets to %s", ErrUnbalanced, asset, sum.MinorString())
		}
	}
	return nil
}

// ensureReferencedSystemAccounts auto-provisions any treasury/system account a
// posting references by its deterministic id ("sys:<TYPE>:<ASSET>"). The ledger
// OWNS these pooled accounts, so unlike user wallets it may create them on first
// use — which lets the orchestrator post into e.g. sys:SUSPENSE:USD without an
// out-of-band setup step. User accounts are never auto-created here; an unknown
// non-system account still fails validation as ErrAccountNotFound.
func (s *Service) ensureReferencedSystemAccounts(ctx context.Context, postings []Posting) error {
	for _, p := range postings {
		// "pending:<userAccountId>" — the per-user incoming companion the deposit
		// saga credits on "detected" and drains on "confirmed". It is a ledger-owned
		// companion (like sys: accounts), so we create it on first reference,
		// mirroring the leg's asset/scale. GetBalance reads it as pending_incoming.
		if strings.HasPrefix(p.AccountID, "pending:") {
			if _, err := s.store.EnsureAccount(ctx, Account{
				ID:        p.AccountID,
				Type:      AccountTypeInFlight,
				OwnerID:   "TREASURY",
				Asset:     p.Amount.Asset(),
				Scale:     p.Amount.Scale(),
				CreatedAt: s.now().UTC(),
			}); err != nil {
				return err
			}
			continue
		}

		const prefix = "sys:"
		if !strings.HasPrefix(p.AccountID, prefix) {
			continue
		}
		rest := p.AccountID[len(prefix):]
		sep := strings.IndexByte(rest, ':')
		if sep <= 0 {
			continue // malformed; let validation surface ErrAccountNotFound
		}
		typ, ok := accountTypeFromShort(rest[:sep])
		if !ok {
			continue
		}
		if _, err := s.ensureSystem(ctx, typ, p.Amount.Asset(), p.Amount.Scale()); err != nil {
			return err
		}
	}
	return nil
}

// ---- Reserve / Commit / Release: two-phase withdrawal ----------------------

// ReserveCmd is the decoded ReserveRequest.
type ReserveCmd struct {
	IdempotencyKey string
	UserAccountID  string
	Amount         money.Money // principal
	MaxNetworkFee  money.Money
}

// ReserveResult is the decoded ReserveResponse.
type ReserveResult struct {
	ReservationID string
}

// Reserve is phase one of a withdrawal. It debits the user wallet and credits an
// in-flight holding account for (principal + maxNetworkFee), so the moment the
// orchestrator starts touching the chain those funds can no longer be spent
// twice. Reserving the max fee alongside the principal fences the user's wallet
// against a gas spike between request and broadcast.
func (s *Service) Reserve(ctx context.Context, cmd ReserveCmd) (ReserveResult, error) {
	user, err := s.store.GetAccount(ctx, cmd.UserAccountID)
	if err != nil {
		return ReserveResult{}, fmt.Errorf("user account: %w", err)
	}
	if err := assertSameUnit(user, cmd.Amount); err != nil {
		return ReserveResult{}, err
	}
	if err := assertSameUnit(user, cmd.MaxNetworkFee); err != nil {
		return ReserveResult{}, err
	}
	total, err := cmd.Amount.Add(cmd.MaxNetworkFee)
	if err != nil {
		return ReserveResult{}, err
	}

	// Overdraft guard: a user wallet is our liability and may never go negative.
	available, err := s.store.Balance(ctx, user.ID)
	if err != nil {
		return ReserveResult{}, err
	}
	if cmp, _ := available.Cmp(total); cmp < 0 {
		return ReserveResult{}, fmt.Errorf("%w: have %s, need %s",
			ErrInsufficientFunds, available.String(), total.String())
	}

	inflight, err := s.ensureSystem(ctx, AccountTypeInFlight, user.Asset, user.Scale)
	if err != nil {
		return ReserveResult{}, err
	}

	rsvID := newID("rsv")
	reserveTxn := Transaction{
		ID:             newID("txn"),
		IdempotencyKey: cmd.IdempotencyKey,
		Reference:      "reserve:" + rsvID,
		Postings: []Posting{
			{AccountID: user.ID, Amount: total.Neg()}, // debit user
			{AccountID: inflight.ID, Amount: total},   // credit in-flight
		},
		Metadata: map[string]string{"ledger.phase": "reserve", "reservation_id": rsvID},
		PostedAt: s.now().UTC(),
	}
	reserveTxn.Fingerprint = fingerprint(reserveTxn.Reference, reserveTxn.Postings)

	rsv := Reservation{
		ID:                rsvID,
		IdempotencyKey:    cmd.IdempotencyKey,
		UserAccountID:     user.ID,
		InFlightAccountID: inflight.ID,
		Principal:         cmd.Amount,
		MaxFee:            cmd.MaxNetworkFee,
		Status:            ReservationOpen,
		CreatedAt:         s.now().UTC(),
		UpdatedAt:         s.now().UTC(),
	}
	stored, _, err := s.store.CreateReservation(ctx, rsv, reserveTxn)
	if err != nil {
		return ReserveResult{}, fmt.Errorf("create reservation: %w", err)
	}
	// On idempotent replay `stored` is the ORIGINAL reservation, so the caller
	// transparently gets the same id — at-least-once delivery never double-holds.
	return ReserveResult{ReservationID: stored.ID}, nil
}

// CommitCmd is the decoded CommitReservationRequest.
type CommitCmd struct {
	ReservationID       string
	ActualNetworkFee    money.Money
	SettlementReference string // on-chain tx hash
}

// CommitResult is the decoded CommitReservationResponse.
type CommitResult struct {
	TransactionID string
}

// CommitReservation is phase two on success. The held amount flows out of
// in-flight into the hot custody pool (principal) and the network-fee expense
// account (actual gas), and any fee we reserved but did not spend is refunded to
// the user. By construction the legs net to zero, so value is conserved.
func (s *Service) CommitReservation(ctx context.Context, cmd CommitCmd) (CommitResult, error) {
	rsv, err := s.store.GetReservation(ctx, cmd.ReservationID)
	if err != nil {
		return CommitResult{}, err
	}
	// Idempotent replay: already committed -> return the original settle txn.
	if rsv.Status == ReservationCommitted {
		return CommitResult{TransactionID: rsv.SettleTxID}, nil
	}
	if rsv.Status != ReservationOpen {
		return CommitResult{}, ErrReservationClosed
	}
	if cmd.ActualNetworkFee.Asset() != rsv.MaxFee.Asset() || cmd.ActualNetworkFee.Scale() != rsv.MaxFee.Scale() {
		return CommitResult{}, fmt.Errorf("%w: fee asset/scale", ErrAssetMismatch)
	}
	if cmp, _ := cmd.ActualNetworkFee.Cmp(rsv.MaxFee); cmp > 0 {
		return CommitResult{}, fmt.Errorf("%w: actual %s > max %s",
			ErrFeeExceedsReserved, cmd.ActualNetworkFee.String(), rsv.MaxFee.String())
	}

	total, err := rsv.total()
	if err != nil {
		return CommitResult{}, err
	}
	refund, err := rsv.MaxFee.Sub(cmd.ActualNetworkFee)
	if err != nil {
		return CommitResult{}, err
	}

	hot, err := s.ensureSystem(ctx, AccountTypeOmnibusHot, rsv.Principal.Asset(), rsv.Principal.Scale())
	if err != nil {
		return CommitResult{}, err
	}
	netfee, err := s.ensureSystem(ctx, AccountTypeNetworkFee, rsv.MaxFee.Asset(), rsv.MaxFee.Scale())
	if err != nil {
		return CommitResult{}, err
	}

	postings := []Posting{
		{AccountID: rsv.InFlightAccountID, Amount: total.Neg()}, // drain the hold
		{AccountID: hot.ID, Amount: rsv.Principal},              // principal settles to hot custody
		{AccountID: netfee.ID, Amount: cmd.ActualNetworkFee},    // gas recognised as expense
	}
	if refund.Sign() > 0 {
		postings = append(postings, Posting{AccountID: rsv.UserAccountID, Amount: refund}) // refund unused fee
	}

	settleTxn := Transaction{
		ID:             newID("txn"),
		IdempotencyKey: cmd.ReservationID + ":commit", // deterministic -> at-least-once safe
		Reference:      "commit:" + rsv.ID,
		Postings:       postings,
		Metadata: map[string]string{
			"ledger.phase":         "commit",
			"reservation_id":       rsv.ID,
			"settlement_reference": cmd.SettlementReference,
		},
		PostedAt: s.now().UTC(),
	}
	settleTxn.Fingerprint = fingerprint(settleTxn.Reference, settleTxn.Postings)

	stored, _, err := s.store.SettleReservation(ctx, rsv.ID, ReservationCommitted, settleTxn)
	if err != nil {
		return CommitResult{}, fmt.Errorf("commit reservation: %w", err)
	}
	return CommitResult{TransactionID: stored.SettleTxID}, nil
}

// ReleaseCmd is the decoded ReleaseReservationRequest.
type ReleaseCmd struct {
	ReservationID string
	Reason        string
}

// ReleaseResult is the decoded ReleaseReservationResponse.
type ReleaseResult struct {
	TransactionID string
}

// ReleaseReservation is phase two on failure (the broadcast was dropped,
// replaced, or reverted). It reverses the hold in full — in-flight back to the
// user — as a NEW compensating transaction. We never delete the reserve posting;
// the audit trail must show that money was held and then returned.
func (s *Service) ReleaseReservation(ctx context.Context, cmd ReleaseCmd) (ReleaseResult, error) {
	rsv, err := s.store.GetReservation(ctx, cmd.ReservationID)
	if err != nil {
		return ReleaseResult{}, err
	}
	if rsv.Status == ReservationReleased {
		return ReleaseResult{TransactionID: rsv.SettleTxID}, nil
	}
	if rsv.Status != ReservationOpen {
		return ReleaseResult{}, ErrReservationClosed
	}

	total, err := rsv.total()
	if err != nil {
		return ReleaseResult{}, err
	}
	settleTxn := Transaction{
		ID:             newID("txn"),
		IdempotencyKey: cmd.ReservationID + ":release",
		Reference:      "release:" + rsv.ID,
		Postings: []Posting{
			{AccountID: rsv.InFlightAccountID, Amount: total.Neg()}, // drain the hold
			{AccountID: rsv.UserAccountID, Amount: total},           // funds returned to user
		},
		Metadata: map[string]string{
			"ledger.phase":   "release",
			"reservation_id": rsv.ID,
			"reason":         cmd.Reason,
		},
		PostedAt: s.now().UTC(),
	}
	settleTxn.Fingerprint = fingerprint(settleTxn.Reference, settleTxn.Postings)

	stored, _, err := s.store.SettleReservation(ctx, rsv.ID, ReservationReleased, settleTxn)
	if err != nil {
		return ReleaseResult{}, fmt.Errorf("release reservation: %w", err)
	}
	return ReleaseResult{TransactionID: stored.SettleTxID}, nil
}

// ---- GetBalance ------------------------------------------------------------

// BalanceResult is the decoded GetBalanceResponse: three views of the same
// account that together tell the user what they can spend, what is locked, and
// what is arriving.
type BalanceResult struct {
	Available       money.Money // settled, spendable now
	Reserved        money.Money // held in open in-flight withdrawals
	PendingIncoming money.Money // deposits detected on-chain but not yet final
}

// GetBalance derives all three balances from the immutable journal:
//   - available: the net of the account's own postings;
//   - reserved: the sum of still-open reservations against it (already debited
//     from available, surfaced so the UI can show "locked");
//   - pending_incoming: the balance of the account's companion pending bucket,
//     where the deposit flow parks funds between "detected" and "final".
func (s *Service) GetBalance(ctx context.Context, accountID string) (BalanceResult, error) {
	acct, err := s.store.GetAccount(ctx, accountID)
	if err != nil {
		return BalanceResult{}, err
	}
	available, err := s.store.Balance(ctx, accountID)
	if err != nil {
		return BalanceResult{}, err
	}

	reserved := money.Zero(acct.Asset, acct.Scale)
	open, err := s.store.OpenReservations(ctx, accountID)
	if err != nil {
		return BalanceResult{}, err
	}
	for _, r := range open {
		t, err := r.total()
		if err != nil {
			return BalanceResult{}, err
		}
		reserved, err = reserved.Add(t)
		if err != nil {
			return BalanceResult{}, err
		}
	}

	// pending_incoming lives in a per-user companion account (id "pending:<acct>")
	// that the deposit saga credits on "detected" and sweeps on "confirmed". If
	// it has not been provisioned yet, the pending balance is simply zero.
	pending := money.Zero(acct.Asset, acct.Scale)
	if p, err := s.store.Balance(ctx, pendingAccountID(accountID)); err == nil {
		pending = p
	}

	return BalanceResult{Available: available, Reserved: reserved, PendingIncoming: pending}, nil
}

func pendingAccountID(userAccountID string) string { return "pending:" + userAccountID }

func assertSameUnit(a Account, m money.Money) error {
	if a.Asset != m.Asset() || a.Scale != m.Scale() {
		return fmt.Errorf("%w: account %s is %s(scale %d), amount is %s(scale %d)",
			ErrAssetMismatch, a.ID, a.Asset, a.Scale, m.Asset(), m.Scale())
	}
	return nil
}
