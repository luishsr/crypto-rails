// ledger-core is the synchronous, immutable, double-entry source of truth for
// value in Crypto Rails. It deliberately depends on NOTHING outside the Go
// standard library.
//
// Why zero dependencies?
//   1. Supply-chain surface area on the one service that can move money should
//      be as close to zero as we can make it. The stdlib is the most-audited Go
//      code in existence.
//   2. The repo must `go build` reproducibly in an air-gapped CI with no module
//      proxy. Money correctness can't be gated on a network fetch.
//
// In production the gRPC server and protobuf types are generated from
// proto/ledger/v1/ledger.proto via `buf generate`, and the Postgres driver
// (pgx) is registered through a build-tagged blank import. Both are wired around
// the SAME domain core in internal/ledger, so this offline build and the
// generated build share one set of invariants.
module github.com/soaresluis/crypto-rails/services/ledger-core

go 1.25
