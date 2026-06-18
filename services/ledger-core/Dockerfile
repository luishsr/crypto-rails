# syntax=docker/dockerfile:1
# -----------------------------------------------------------------------------
# ledger-core — multi-stage build.
#
# Stage 1 compiles a fully static binary; stage 2 ships it on a distroless base.
# The result is a tiny (~15 MB), non-root image with no shell and no package
# manager — the minimal attack surface you want on the one service that moves
# money.
# -----------------------------------------------------------------------------

# ---- build stage ------------------------------------------------------------
FROM golang:1.25 AS build
WORKDIR /src

# Copy go.mod first so the dependency layer is cached independently of source
# changes. ledger-core has ZERO third-party deps, so this is just the module
# metadata and `go mod download` is a near-instant no-op — but the layering
# convention is kept for when generated gRPC/pgx code is added in CI.
COPY services/ledger-core/go.mod ./
RUN go mod download

COPY services/ledger-core/ ./

# CGO_ENABLED=0 => a static binary that runs on a scratch/distroless base with
# no libc. -trimpath and the -s -w ldflags strip local paths and debug info for
# a smaller, reproducible artifact.
RUN CGO_ENABLED=0 GOOS=linux go build \
        -trimpath -ldflags="-s -w" \
        -o /out/ledger-core ./cmd/ledger-core

# ---- runtime stage ----------------------------------------------------------
# distroless/static: no shell, no package manager, runs as nonroot by default.
FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/ledger-core /usr/local/bin/ledger-core

# gRPC port in production; the offline JSON transport listens here too.
EXPOSE 50051

USER nonroot:nonroot
ENTRYPOINT ["/usr/local/bin/ledger-core"]
