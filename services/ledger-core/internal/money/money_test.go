package money

import (
	"errors"
	"math/big"
	"testing"
)

func TestAddSameAsset(t *testing.T) {
	a := FromMinorInt64("USD", 2, 150) // $1.50
	b := FromMinorInt64("USD", 2, 250) // $2.50
	got, err := a.Add(b)
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if got.MinorString() != "400" {
		t.Fatalf("want 400, got %s", got.MinorString())
	}
	// Immutability: a and b must be untouched.
	if a.MinorString() != "150" || b.MinorString() != "250" {
		t.Fatalf("operands mutated: a=%s b=%s", a.MinorString(), b.MinorString())
	}
}

func TestAddRejectsMismatch(t *testing.T) {
	usd := FromMinorInt64("USD", 2, 1)
	eur := FromMinorInt64("EUR", 2, 1)
	if _, err := usd.Add(eur); !errors.Is(err, ErrMismatch) {
		t.Fatalf("want ErrMismatch for cross-asset add, got %v", err)
	}
	// Same asset, different scale is ALSO a mismatch: the integers mean
	// different things, so adding them would silently corrupt value.
	usd6 := FromMinorInt64("USD", 6, 1)
	if _, err := usd.Add(usd6); !errors.Is(err, ErrMismatch) {
		t.Fatalf("want ErrMismatch for cross-scale add, got %v", err)
	}
}

func TestNegAndIsZero(t *testing.T) {
	z := Zero("BTC", 8)
	if !z.IsZero() {
		t.Fatal("Zero should be zero")
	}
	v := FromMinorInt64("BTC", 8, 21000)
	n := v.Neg()
	if !n.IsNegative() {
		t.Fatal("Neg of positive should be negative")
	}
	sum, err := v.Add(n)
	if err != nil {
		t.Fatal(err)
	}
	if !sum.IsZero() {
		t.Fatalf("v + (-v) should be zero, got %s", sum.MinorString())
	}
}

// TestWeiBeyondInt64 is the load-bearing test: ETH has 18 decimals, so even a
// single ETH (10^18 wei) overflows int64 (max ~9.2*10^18). A real withdrawal of
// thousands of ETH must round-trip exactly.
func TestWeiBeyondInt64(t *testing.T) {
	// 12,345 ETH in wei = 12345 * 10^18.
	wei := new(big.Int).Mul(big.NewInt(12345), new(big.Int).Exp(big.NewInt(10), big.NewInt(18), nil))
	m := FromMinor("ETH", 18, wei)
	const want = "12345000000000000000000"
	if m.MinorString() != want {
		t.Fatalf("want %s, got %s", want, m.MinorString())
	}
	// Parsing the same decimal string back must be identical.
	parsed, err := Parse("ETH", 18, want)
	if err != nil {
		t.Fatal(err)
	}
	if !parsed.Equal(m) {
		t.Fatalf("parse round-trip mismatch: %s != %s", parsed.MinorString(), m.MinorString())
	}
}

func TestParseInvalid(t *testing.T) {
	if _, err := Parse("USD", 2, "1.5"); !errors.Is(err, ErrParse) {
		t.Fatalf("decimal point in minor units must fail, got %v", err)
	}
	if _, err := Parse("USD", 2, "abc"); !errors.Is(err, ErrParse) {
		t.Fatalf("garbage must fail, got %v", err)
	}
}

func TestStringFormatting(t *testing.T) {
	cases := []struct {
		asset string
		scale uint32
		minor int64
		want  string
	}{
		{"USD", 2, 150, "1.50 USD"},
		{"USD", 2, 5, "0.05 USD"},
		{"USD", 2, -150, "-1.50 USD"},
		{"JPY", 0, 500, "500 JPY"},
		{"ETH", 18, 1, "0.000000000000000001 ETH"},
	}
	for _, c := range cases {
		got := FromMinorInt64(c.asset, c.scale, c.minor).String()
		if got != c.want {
			t.Errorf("FromMinorInt64(%s,%d,%d).String() = %q, want %q",
				c.asset, c.scale, c.minor, got, c.want)
		}
	}
}

func TestZeroValueMoneySafe(t *testing.T) {
	// A zero-value Money{} (nil units) must not panic on any read.
	var m Money
	if !m.IsZero() {
		t.Fatal("zero-value Money should read as zero")
	}
	if m.MinorString() != "0" {
		t.Fatalf("zero-value MinorString want 0, got %s", m.MinorString())
	}
}

func TestUnitsReturnsCopy(t *testing.T) {
	m := FromMinorInt64("USD", 2, 100)
	got := m.Units()
	got.Add(got, big.NewInt(999)) // mutate the returned copy
	if m.MinorString() != "100" {
		t.Fatalf("Units() leaked internal pointer: %s", m.MinorString())
	}
}
