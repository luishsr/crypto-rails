package ledger

import "errors"

// Domain sentinel errors. They are deliberately coarse and stable: the
// transport layer (grpcserver) maps each to a gRPC status code, and callers
// branch on errors.Is, never on string matching.
//
// Why sentinels instead of typed errors with fields? The ledger's failure modes
// are few and categorical — an operation is either balanced or not, idempotent
// replay or not, account present or not. Wrapping these with %w preserves the
// category while letting each call site attach context.
var (
	// ErrUnbalanced means a transaction's postings did not net to zero for at
	// least one asset. This is THE double-entry invariant; violating it is a
	// caller bug and maps to INVALID_ARGUMENT.
	ErrUnbalanced = errors.New("ledger: postings do not net to zero per asset")

	// ErrNoPostings means a transaction carried zero legs. A transaction must
	// move something.
	ErrNoPostings = errors.New("ledger: transaction has no postings")

	// ErrAccountNotFound means a referenced account does not exist. User-wallet
	// accounts are provisioned out-of-band (onboarding/wallet service); the
	// ledger refuses to invent them, because a typo'd account id must never
	// silently create a second balance.
	ErrAccountNotFound = errors.New("ledger: account not found")

	// ErrAssetMismatch means a posting's asset/scale did not match the account
	// it targets (you cannot post BTC into a USD account).
	ErrAssetMismatch = errors.New("ledger: posting asset does not match account")

	// ErrInsufficientFunds means a Reserve would push a user wallet below zero.
	// User wallets are liabilities we owe the customer; they may not go
	// negative, or we would be lending money we were never given.
	ErrInsufficientFunds = errors.New("ledger: insufficient available balance")

	// ErrReservationNotFound means a commit/release referenced an unknown
	// reservation id.
	ErrReservationNotFound = errors.New("ledger: reservation not found")

	// ErrReservationClosed means a reservation was already committed or released
	// and cannot transition again to a DIFFERENT terminal state. (Re-issuing the
	// SAME terminal transition is an idempotent replay, not an error.)
	ErrReservationClosed = errors.New("ledger: reservation already in a terminal state")

	// ErrFeeExceedsReserved means the actual network fee at commit time was
	// larger than the max fee reserved up-front. The reservation deliberately
	// fences the user's downside; we refuse to overrun it.
	ErrFeeExceedsReserved = errors.New("ledger: actual network fee exceeds reserved max")

	// ErrIdempotencyConflict means the same idempotency key was reused with a
	// materially different payload. At-least-once delivery means we MUST accept
	// duplicate keys, but a duplicate key with different content signals a bug
	// or an attack, and silently returning the original would hide it.
	ErrIdempotencyConflict = errors.New("ledger: idempotency key reused with a different payload")
)
