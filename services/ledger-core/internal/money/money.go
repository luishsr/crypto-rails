// Package money is the value type for the whole ledger. Every cent, satoshi and
// wei that flows through Crypto Rails is represented here.
//
// The single most important rule of a banking core: MONEY IS NEVER A FLOAT.
// Floats lose pennies to rounding, and a ledger that loses pennies is not a
// ledger. We therefore model an amount as:
//
//		(asset, scale, units)
//
//	  - units is an arbitrary-precision *big.Int of MINOR units (cents, satoshi,
//	    wei). big.Int — not int64 — because 1 ETH = 10^18 wei already overflows
//	    int64, and a whale moving thousands of ETH overflows it by orders of
//	    magnitude. This mirrors the proto `Money.units` decimal-string field.
//	  - scale is how many fractional digits the minor unit represents (USD=2,
//	    BTC=8, ETH=18). It is metadata for *display and validation only*; all
//	    arithmetic happens on the integer minor units, so it is always exact.
//	  - asset is the currency/symbol. Arithmetic across different assets, or even
//	    the same asset at a different scale, is a programming error and is
//	    rejected rather than silently coerced.
//
// Money values are immutable: every operation returns a new Money and never
// mutates the receiver's underlying big.Int. This makes them safe to share
// across goroutines and impossible to alias-corrupt.
package money

import (
	"errors"
	"fmt"
	"math/big"
)

// ErrMismatch is returned when an operation combines two Money values that do
// not share the same asset and scale. Callers should treat this as a bug, not a
// runtime condition: balancing a transaction across mismatched units is never
// valid double-entry.
var ErrMismatch = errors.New("money: asset/scale mismatch")

// ErrParse is returned when a minor-unit string is not a valid signed integer.
var ErrParse = errors.New("money: invalid minor-unit string")

// Money is an immutable amount in minor units of a single asset.
type Money struct {
	asset string
	scale uint32
	units *big.Int // minor units; nil is treated as zero (see bi()).
}

// Zero returns a zero amount in the given asset/scale. Used as the identity for
// summing postings and as the starting balance of a fresh account.
func Zero(asset string, scale uint32) Money {
	return Money{asset: asset, scale: scale, units: big.NewInt(0)}
}

// FromMinor builds a Money from minor units, defensively copying the big.Int so
// the caller cannot later mutate our internal state.
func FromMinor(asset string, scale uint32, units *big.Int) Money {
	v := big.NewInt(0)
	if units != nil {
		v.Set(units)
	}
	return Money{asset: asset, scale: scale, units: v}
}

// FromMinorInt64 is a convenience constructor for small, test-sized amounts.
func FromMinorInt64(asset string, scale uint32, units int64) Money {
	return Money{asset: asset, scale: scale, units: big.NewInt(units)}
}

// Parse builds a Money from a signed integer string of minor units. This is the
// boundary decoder for the wire format (proto `Money.units` is exactly such a
// string, chosen precisely because wei does not fit any fixed-width integer).
func Parse(asset string, scale uint32, minorUnits string) (Money, error) {
	v, ok := new(big.Int).SetString(minorUnits, 10)
	if !ok {
		return Money{}, fmt.Errorf("%w: %q", ErrParse, minorUnits)
	}
	return Money{asset: asset, scale: scale, units: v}, nil
}

// bi returns the underlying big.Int, tolerating the zero-value Money{} whose
// units pointer is nil. Every read goes through here so nil never panics.
func (m Money) bi() *big.Int {
	if m.units == nil {
		return big.NewInt(0)
	}
	return m.units
}

// Asset returns the asset code.
func (m Money) Asset() string { return m.asset }

// Scale returns the number of fractional digits in the minor unit.
func (m Money) Scale() uint32 { return m.scale }

// Units returns a COPY of the minor units, so callers cannot mutate internals.
func (m Money) Units() *big.Int { return new(big.Int).Set(m.bi()) }

// MinorString returns the signed integer minor units, e.g. "1000000000000000000".
// This is the canonical wire encoding (proto `Money.units`).
func (m Money) MinorString() string { return m.bi().String() }

// IsZero reports whether the amount is exactly zero.
func (m Money) IsZero() bool { return m.bi().Sign() == 0 }

// Sign returns -1, 0 or +1.
func (m Money) Sign() int { return m.bi().Sign() }

// IsNegative reports whether the amount is below zero (a debit, by our sign
// convention: credits are positive, debits are negative — see ADR-0005).
func (m Money) IsNegative() bool { return m.bi().Sign() < 0 }

// Neg returns the additive inverse. Reservation reversals and compensating
// transactions are built by negating the original legs.
func (m Money) Neg() Money {
	return Money{asset: m.asset, scale: m.scale, units: new(big.Int).Neg(m.bi())}
}

// Add returns m+o, rejecting any attempt to add across different assets/scales.
func (m Money) Add(o Money) (Money, error) {
	if err := m.compatible(o); err != nil {
		return Money{}, err
	}
	return Money{asset: m.asset, scale: m.scale, units: new(big.Int).Add(m.bi(), o.bi())}, nil
}

// Sub returns m-o, with the same asset/scale guard as Add.
func (m Money) Sub(o Money) (Money, error) {
	if err := m.compatible(o); err != nil {
		return Money{}, err
	}
	return Money{asset: m.asset, scale: m.scale, units: new(big.Int).Sub(m.bi(), o.bi())}, nil
}

// Cmp compares m and o (-1, 0, +1). Errors on asset/scale mismatch so we never
// pretend ETH and BTC are comparable.
func (m Money) Cmp(o Money) (int, error) {
	if err := m.compatible(o); err != nil {
		return 0, err
	}
	return m.bi().Cmp(o.bi()), nil
}

// Equal reports value equality including asset and scale.
func (m Money) Equal(o Money) bool {
	return m.asset == o.asset && m.scale == o.scale && m.bi().Cmp(o.bi()) == 0
}

func (m Money) compatible(o Money) error {
	if m.asset != o.asset || m.scale != o.scale {
		return fmt.Errorf("%w: %s(scale %d) vs %s(scale %d)",
			ErrMismatch, m.asset, m.scale, o.asset, o.scale)
	}
	return nil
}

// String renders a human-readable decimal, e.g. "1.50 USD" or "-0.000000000000000001 ETH".
// Note this is for logs and READMEs only: the wire format is always MinorString.
func (m Money) String() string {
	abs := new(big.Int).Abs(m.bi())
	digits := abs.String()
	sign := ""
	if m.bi().Sign() < 0 {
		sign = "-"
	}
	if m.scale == 0 {
		return fmt.Sprintf("%s%s %s", sign, digits, m.asset)
	}
	sc := int(m.scale)
	// Left-pad so there is at least one integer digit before the decimal point.
	for len(digits) <= sc {
		digits = "0" + digits
	}
	intPart := digits[:len(digits)-sc]
	fracPart := digits[len(digits)-sc:]
	return fmt.Sprintf("%s%s.%s %s", sign, intPart, fracPart, m.asset)
}
