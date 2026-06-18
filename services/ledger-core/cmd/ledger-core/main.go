// Command ledger-core runs the immutable double-entry ledger.
//
// TRANSPORT NOTE. The PRODUCTION transport for ledger-core is gRPC on
// LEDGER_GRPC_ADDR (port 50051), implementing the cryptorails.ledger.v1
// LedgerService generated from proto/ledger/v1/ledger.proto. Because this
// showcase repo must build with no network access, we cannot vendor the
// grpc/protobuf modules, so this binary serves the SAME handlers
// (internal/grpcserver.Server) over net/http + JSON instead. The wire shape is
// 1:1 with the proto messages; only the framing differs. Swapping to real gRPC
// is mechanical: register grpcserver.Server on a grpc.Server and delete this
// HTTP shim.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"time"

	"github.com/soaresluis/crypto-rails/services/ledger-core/internal/grpcserver"
	"github.com/soaresluis/crypto-rails/services/ledger-core/internal/ledger"
)

func main() {
	addr := envOr("LEDGER_GRPC_ADDR", ":50051")
	dsn := os.Getenv("LEDGER_DB_DSN")

	store := openStore(dsn)
	svc := ledger.NewService(store)
	srv := grpcserver.New(svc)

	mux := http.NewServeMux()
	register(mux, srv, svc)

	httpServer := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	log.Printf("ledger-core listening on %s (JSON transport; gRPC is the production transport)", addr)
	if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("server error: %v", err)
	}
}

// openStore selects persistence. With a DSN we use Postgres (production); with
// none — or if the pgx driver isn't registered in this offline build — we fall
// back to the in-memory store so `go run` works out of the box.
func openStore(dsn string) ledger.Store {
	if dsn == "" {
		log.Print("LEDGER_DB_DSN unset: using in-memory store (local/dev)")
		return ledger.NewMemStore()
	}
	pg, err := ledger.NewPostgresStore(dsn)
	if err != nil {
		log.Printf("postgres unavailable (%v); falling back to in-memory store", err)
		return ledger.NewMemStore()
	}
	log.Print("using PostgreSQL store")
	return pg
}

// register wires the LedgerService methods as JSON-over-HTTP routes. Each route
// decodes the proto-mirroring request, invokes the handler, and maps domain
// errors to HTTP statuses via the shared status code table.
func register(mux *http.ServeMux, srv *grpcserver.Server, svc *ledger.Service) {
	handle(mux, "/v1/transactions:post", func(ctx context.Context, req *grpcserver.PostTransactionRequest) (any, error) {
		return srv.PostTransaction(ctx, req)
	})
	handle(mux, "/v1/reservations:reserve", func(ctx context.Context, req *grpcserver.ReserveRequest) (any, error) {
		return srv.Reserve(ctx, req)
	})
	handle(mux, "/v1/reservations:commit", func(ctx context.Context, req *grpcserver.CommitReservationRequest) (any, error) {
		return srv.CommitReservation(ctx, req)
	})
	handle(mux, "/v1/reservations:release", func(ctx context.Context, req *grpcserver.ReleaseReservationRequest) (any, error) {
		return srv.ReleaseReservation(ctx, req)
	})
	handle(mux, "/v1/balances:get", func(ctx context.Context, req *grpcserver.GetBalanceRequest) (any, error) {
		return srv.GetBalance(ctx, req)
	})

	// Out-of-band admin convenience: provision a user wallet. The proto API has
	// no CreateAccount because account provisioning is owned by the onboarding/
	// wallet service, but the local demo needs a way to mint the accounts the
	// ledger RPCs assume already exist.
	handle(mux, "/v1/accounts:provisionUser", func(ctx context.Context, req *provisionUserRequest) (any, error) {
		acct, err := svc.ProvisionUserAccount(ctx, req.OwnerID, req.Asset, req.Scale)
		if err != nil {
			return nil, err
		}
		return provisionUserResponse{AccountID: acct.ID}, nil
	})

	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
}

type provisionUserRequest struct {
	OwnerID string `json:"ownerId"`
	Asset   string `json:"asset"`
	Scale   uint32 `json:"scale"`
}
type provisionUserResponse struct {
	AccountID string `json:"accountId"`
}

// handle adapts a typed (ctx, *Req) -> (resp, error) handler into an HTTP route,
// centralising JSON decode/encode and the domain-error -> HTTP-status mapping so
// every endpoint behaves identically. Generics keep it type-safe per route.
func handle[Req any](mux *http.ServeMux, path string, fn func(context.Context, *Req) (any, error)) {
	mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, "use POST")
			return
		}
		var req Req
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		resp, err := fn(r.Context(), &req)
		if err != nil {
			writeError(w, httpStatus(grpcserver.CodeOf(err)), err.Error())
			return
		}
		writeJSON(w, http.StatusOK, resp)
	})
}

func httpStatus(c grpcserver.Code) int {
	switch c {
	case grpcserver.CodeOK:
		return http.StatusOK
	case grpcserver.CodeInvalidArgument:
		return http.StatusBadRequest
	case grpcserver.CodeNotFound:
		return http.StatusNotFound
	case grpcserver.CodeFailedPrecondition, grpcserver.CodeAlreadyExists:
		return http.StatusConflict
	default:
		return http.StatusInternalServerError
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}
