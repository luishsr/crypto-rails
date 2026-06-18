// Package grpcserver is the transport-facing handler layer for LedgerService.
//
// IN PRODUCTION this file is paired with code generated from
// proto/ledger/v1/ledger.proto by `buf generate`: the generated
// LedgerServiceServer interface, the protobuf request/response structs, and the
// gRPC wiring. The method bodies here would simply translate the generated
// protobuf messages to the domain commands in internal/ledger and back.
//
// IN THIS OFFLINE BUILD we cannot pull the protobuf/grpc modules, so the request
// and response types below are hand-written mirrors of the proto messages (same
// fields, same semantics), and the server is a plain struct. main.go exposes
// these handlers over net/http + JSON so the whole thing compiles, runs, and is
// testable with only the standard library. The domain logic — the part that
// actually matters — is identical on both paths.
package grpcserver

import (
	"context"
	"errors"
	"time"

	"github.com/soaresluis/crypto-rails/services/ledger-core/internal/ledger"
	"github.com/soaresluis/crypto-rails/services/ledger-core/internal/money"
)

// ---- wire DTOs (mirror cryptorails.ledger.v1 messages) ---------------------

// Money mirrors the proto Money: integer minor units as a STRING (wei overflows
// int64) plus asset and scale.
type Money struct {
	Asset string `json:"asset"`
	Units string `json:"units"`
	Scale uint32 `json:"scale"`
}

// Posting mirrors proto Posting.
type Posting struct {
	AccountID string `json:"accountId"`
	Amount    Money  `json:"amount"`
}

// PostTransactionRequest mirrors proto PostTransactionRequest.
type PostTransactionRequest struct {
	IdempotencyKey string            `json:"idempotencyKey"`
	Reference      string            `json:"reference"`
	Postings       []Posting         `json:"postings"`
	Metadata       map[string]string `json:"metadata"`
}

// PostTransactionResponse mirrors proto PostTransactionResponse.
type PostTransactionResponse struct {
	TransactionID    string    `json:"transactionId"`
	IdempotentReplay bool      `json:"idempotentReplay"`
	PostedAt         time.Time `json:"postedAt"`
}

// ReserveRequest mirrors proto ReserveRequest.
type ReserveRequest struct {
	IdempotencyKey string `json:"idempotencyKey"`
	UserAccountID  string `json:"userAccountId"`
	Amount         Money  `json:"amount"`
	MaxNetworkFee  Money  `json:"maxNetworkFee"`
}

// ReserveResponse mirrors proto ReserveResponse.
type ReserveResponse struct {
	ReservationID string `json:"reservationId"`
}

// CommitReservationRequest mirrors proto CommitReservationRequest.
type CommitReservationRequest struct {
	ReservationID       string `json:"reservationId"`
	ActualNetworkFee    Money  `json:"actualNetworkFee"`
	SettlementReference string `json:"settlementReference"`
}

// CommitReservationResponse mirrors proto CommitReservationResponse.
type CommitReservationResponse struct {
	TransactionID string `json:"transactionId"`
}

// ReleaseReservationRequest mirrors proto ReleaseReservationRequest.
type ReleaseReservationRequest struct {
	ReservationID string `json:"reservationId"`
	Reason        string `json:"reason"`
}

// ReleaseReservationResponse mirrors proto ReleaseReservationResponse.
type ReleaseReservationResponse struct {
	TransactionID string `json:"transactionId"`
}

// GetBalanceRequest mirrors proto GetBalanceRequest.
type GetBalanceRequest struct {
	AccountID string `json:"accountId"`
}

// GetBalanceResponse mirrors proto GetBalanceResponse.
type GetBalanceResponse struct {
	Available       Money `json:"available"`
	Reserved        Money `json:"reserved"`
	PendingIncoming Money `json:"pendingIncoming"`
}

// ---- server ----------------------------------------------------------------

// Server implements the LedgerService methods. In prod it would embed
// ledgerv1.UnimplementedLedgerServiceServer; here it is a thin adapter over the
// domain Service.
type Server struct {
	svc *ledger.Service
}

// New returns a Server bound to the domain service.
func New(svc *ledger.Service) *Server { return &Server{svc: svc} }

// PostTransaction is the only write path: atomic, idempotent, balanced.
func (s *Server) PostTransaction(ctx context.Context, req *PostTransactionRequest) (*PostTransactionResponse, error) {
	postings, err := toPostings(req.Postings)
	if err != nil {
		return nil, err
	}
	res, err := s.svc.PostTransaction(ctx, ledger.PostTransactionCmd{
		IdempotencyKey: req.IdempotencyKey,
		Reference:      req.Reference,
		Postings:       postings,
		Metadata:       req.Metadata,
	})
	if err != nil {
		return nil, err
	}
	return &PostTransactionResponse{
		TransactionID:    res.TransactionID,
		IdempotentReplay: res.IdempotentReplay,
		PostedAt:         res.PostedAt,
	}, nil
}

// Reserve is phase one of a withdrawal (debit user, credit in-flight).
func (s *Server) Reserve(ctx context.Context, req *ReserveRequest) (*ReserveResponse, error) {
	amount, err := toMoney(req.Amount)
	if err != nil {
		return nil, err
	}
	fee, err := toMoney(req.MaxNetworkFee)
	if err != nil {
		return nil, err
	}
	res, err := s.svc.Reserve(ctx, ledger.ReserveCmd{
		IdempotencyKey: req.IdempotencyKey,
		UserAccountID:  req.UserAccountID,
		Amount:         amount,
		MaxNetworkFee:  fee,
	})
	if err != nil {
		return nil, err
	}
	return &ReserveResponse{ReservationID: res.ReservationID}, nil
}

// CommitReservation is phase two on success (in-flight -> hot + network fee).
func (s *Server) CommitReservation(ctx context.Context, req *CommitReservationRequest) (*CommitReservationResponse, error) {
	fee, err := toMoney(req.ActualNetworkFee)
	if err != nil {
		return nil, err
	}
	res, err := s.svc.CommitReservation(ctx, ledger.CommitCmd{
		ReservationID:       req.ReservationID,
		ActualNetworkFee:    fee,
		SettlementReference: req.SettlementReference,
	})
	if err != nil {
		return nil, err
	}
	return &CommitReservationResponse{TransactionID: res.TransactionID}, nil
}

// ReleaseReservation is phase two on failure (reverse the hold to the user).
func (s *Server) ReleaseReservation(ctx context.Context, req *ReleaseReservationRequest) (*ReleaseReservationResponse, error) {
	res, err := s.svc.ReleaseReservation(ctx, ledger.ReleaseCmd{
		ReservationID: req.ReservationID,
		Reason:        req.Reason,
	})
	if err != nil {
		return nil, err
	}
	return &ReleaseReservationResponse{TransactionID: res.TransactionID}, nil
}

// GetBalance returns the available / reserved / pending-incoming triad.
func (s *Server) GetBalance(ctx context.Context, req *GetBalanceRequest) (*GetBalanceResponse, error) {
	res, err := s.svc.GetBalance(ctx, req.AccountID)
	if err != nil {
		return nil, err
	}
	return &GetBalanceResponse{
		Available:       fromMoney(res.Available),
		Reserved:        fromMoney(res.Reserved),
		PendingIncoming: fromMoney(res.PendingIncoming),
	}, nil
}

// ---- conversions -----------------------------------------------------------

func toMoney(m Money) (money.Money, error) {
	return money.Parse(m.Asset, m.Scale, m.Units)
}

func fromMoney(m money.Money) Money {
	return Money{Asset: m.Asset(), Units: m.MinorString(), Scale: m.Scale()}
}

func toPostings(in []Posting) ([]ledger.Posting, error) {
	out := make([]ledger.Posting, 0, len(in))
	for _, p := range in {
		amt, err := toMoney(p.Amount)
		if err != nil {
			return nil, err
		}
		out = append(out, ledger.Posting{AccountID: p.AccountID, Amount: amt})
	}
	return out, nil
}

// ---- status mapping --------------------------------------------------------

// Code mirrors the subset of google.rpc.Code (gRPC status codes) the ledger
// uses. The HTTP gateway maps these to HTTP statuses; a real gRPC server maps
// them straight onto status.Error(codes.X, ...).
type Code string

const (
	CodeOK                 Code = "OK"
	CodeInvalidArgument    Code = "INVALID_ARGUMENT"
	CodeNotFound           Code = "NOT_FOUND"
	CodeFailedPrecondition Code = "FAILED_PRECONDITION"
	CodeAlreadyExists      Code = "ALREADY_EXISTS"
	CodeInternal           Code = "INTERNAL"
)

// CodeOf classifies a domain error into a transport status code. Centralising
// the mapping here keeps every transport (gRPC, HTTP) consistent and means call
// sites only ever return wrapped domain errors.
func CodeOf(err error) Code {
	switch {
	case err == nil:
		return CodeOK
	case errors.Is(err, ledger.ErrUnbalanced),
		errors.Is(err, ledger.ErrNoPostings),
		errors.Is(err, ledger.ErrAssetMismatch),
		errors.Is(err, money.ErrParse),
		errors.Is(err, money.ErrMismatch):
		return CodeInvalidArgument
	case errors.Is(err, ledger.ErrAccountNotFound),
		errors.Is(err, ledger.ErrReservationNotFound):
		return CodeNotFound
	case errors.Is(err, ledger.ErrInsufficientFunds),
		errors.Is(err, ledger.ErrFeeExceedsReserved),
		errors.Is(err, ledger.ErrReservationClosed):
		return CodeFailedPrecondition
	case errors.Is(err, ledger.ErrIdempotencyConflict):
		return CodeAlreadyExists
	default:
		return CodeInternal
	}
}
