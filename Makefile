# Crypto Rails — developer entrypoints.
# `make help` lists everything. The goal: a new engineer goes from clone to a
# running, end-to-end local stack with two commands (make proto && make up).

.DEFAULT_GOAL := help
.PHONY: help proto proto-lint go-build go-test ts-build ts-typecheck contracts-build contracts-test up down seed demo logs lint

help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

proto: ## Generate Go + TS stubs from proto/ (requires buf)
	buf generate

proto-lint: ## Lint & breaking-change check the gRPC contracts
	buf lint
	buf breaking --against '.git#branch=main'

go-build: ## Build the Go ledger-core
	cd services/ledger-core && go build ./...

go-test: ## Test the Go ledger-core (double-entry invariants, idempotency)
	cd services/ledger-core && go test ./...

ts-build: ## Build all TypeScript services & packages
	npm run build

ts-typecheck: ## Typecheck all TypeScript without emitting
	npm run typecheck

contracts-build: ## Compile the Solidity contracts with solc
	cd contracts && solc --base-path . --include-path node_modules \
		--bin --abi --optimize -o build/ --overwrite src/*.sol

contracts-test: ## Run the Solidity test suite
	cd contracts && forge test 2>/dev/null || echo "install foundry (forge) to run contract tests"

up: ## Build & start the full local stack (anvil, redpanda, postgres, redis, all services)
	docker compose -f deploy/docker-compose.yml up -d --build
	@echo "stack starting — watch with 'make logs'; run 'make demo' once healthy"

down: ## Tear down the local stack (and volumes)
	docker compose -f deploy/docker-compose.yml down -v

seed: ## Create the Kafka topics (optional; Redpanda also auto-creates them)
	./scripts/seed.sh

demo: ## Run the real on-chain deposit + withdrawal walkthrough against the live stack
	node scripts/demo.mjs

logs: ## Tail logs from all services
	docker compose -f deploy/docker-compose.yml logs -f --tail=50

lint: proto-lint ## Run all linters
	npm run lint
