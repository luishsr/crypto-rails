package ledger

import (
	"time"

	"github.com/soaresluis/crypto-rails/services/ledger-core/internal/money"
)

// AccountType mirrors cryptorails.ledger.v1.AccountType. It is duplicated here
// as a plain Go type rather than imported from generated code so the domain
// core compiles with zero dependencies; the generated enum and this one share
// the same integer values, so wiring between them is a straight cast.
type AccountType int

const (
	AccountTypeUnspecified AccountType = iota // 0
	AccountTypeUserWallet                     // a customer's spendable balance (our liability)
	AccountTypeOmnibusHot                     // pooled on-chain hot custody (asset we control)
	AccountTypeOmnibusCold                    // pooled cold custody (asset we control)
	AccountTypeFeeIncome                      // our revenue from spreads / fee markup
	AccountTypeNetworkFee                     // gas / miner fees paid out (expense)
	AccountTypeInFlight                       // value committed to chain but not yet final
	AccountTypeSuspense                       // unreconciled / manual-review bucket
)

// short is a stable, human-readable tag used to build deterministic system
// account ids (e.g. "sys:HOT:ETH"). Determinism matters: the treasury/omnibus
// accounts must resolve to the same row on every node without coordination.
func (t AccountType) short() string {
	switch t {
	case AccountTypeUserWallet:
		return "USER"
	case AccountTypeOmnibusHot:
		return "HOT"
	case AccountTypeOmnibusCold:
		return "COLD"
	case AccountTypeFeeIncome:
		return "FEEINC"
	case AccountTypeNetworkFee:
		return "NETFEE"
	case AccountTypeInFlight:
		return "INFLIGHT"
	case AccountTypeSuspense:
		return "SUSPENSE"
	default:
		return "UNSPEC"
	}
}

// accountTypeFromShort is the inverse of short(): it maps a system-account tag
// back to its AccountType so the ledger can auto-provision a referenced treasury
// account (e.g. "sys:HOT:ETH") on demand. Ok is false for an unknown tag.
func accountTypeFromShort(s string) (AccountType, bool) {
	for t := AccountTypeUserWallet; t <= AccountTypeSuspense; t++ {
		if t.short() == s {
			return t, true
		}
	}
	return AccountTypeUnspecified, false
}

// Account is a balance bucket. The tuple (owner, asset, type) is what makes an
// account unique in meaning; the id is an opaque ULID. Balances are NOT stored
// on the account — they are always derived by summing immutable postings, so
// the balance can never drift out of agreement with the journal.
type Account struct {
	ID        string
	Type      AccountType
	OwnerID   string // customer id, or "TREASURY" for omnibus/system accounts
	Asset     string
	Scale     uint32
	CreatedAt time.Time
}

// Posting is one leg of a transaction. Sign convention (ADR-0005): credits are
// positive, debits are negative. The legs of a transaction MUST sum to zero per
// asset — that is double-entry, enforced before anything is persisted.
type Posting struct {
	AccountID string
	Amount    money.Money
}

// Transaction is an atomic, immutable group of postings. Once written it is
// never updated or deleted; a mistake is corrected by appending a COMPENSATING
// transaction that reverses it. This append-only property is what makes the
// ledger auditable: history is a fact, not a mutable cache.
type Transaction struct {
	ID             string
	IdempotencyKey string
	Reference      string
	Postings       []Posting
	Metadata       map[string]string
	PostedAt       time.Time

	// Fingerprint is a content hash of the postings+reference. It lets us detect
	// idempotency-key reuse with a DIFFERENT payload (ErrIdempotencyConflict)
	// instead of masking it as a benign replay.
	Fingerprint string
}

// ReservationStatus is the state of a two-phase withdrawal hold.
type ReservationStatus int

const (
	ReservationOpen      ReservationStatus = iota // funds debited from user, held in in-flight
	ReservationCommitted                          // settled on-chain: in-flight -> hot + network fee
	ReservationReleased                           // reversed: funds returned to the user
)

func (s ReservationStatus) String() string {
	switch s {
	case ReservationOpen:
		return "OPEN"
	case ReservationCommitted:
		return "COMMITTED"
	case ReservationReleased:
		return "RELEASED"
	default:
		return "UNKNOWN"
	}
}

// Reservation is the durable record of a two-phase withdrawal. The principal and
// the max network fee are held together so a gas spike between request and
// broadcast can never eat into the user's principal or overdraw the wallet.
type Reservation struct {
	ID                string
	IdempotencyKey    string
	UserAccountID     string
	InFlightAccountID string
	Principal         money.Money
	MaxFee            money.Money
	Status            ReservationStatus
	ReserveTxID       string // the transaction that created the hold
	SettleTxID        string // the commit or release transaction (empty while OPEN)
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

// total is the full amount fenced off from the user wallet (principal + max fee).
func (r Reservation) total() (money.Money, error) {
	return r.Principal.Add(r.MaxFee)
}
