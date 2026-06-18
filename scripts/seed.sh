#!/usr/bin/env bash
# Create the Kafka topics defined in packages/events/src/topics.ts and seed the
# treasury/omnibus accounts. Idempotent: safe to re-run. Requires the stack to
# be up (`make up`). Uses rpk (Redpanda) which speaks the Kafka admin API.
set -euo pipefail

BROKER="${KAFKA_BROKER:-localhost:19092}"
RPK=(docker compose -f "$(dirname "$0")/../deploy/docker-compose.yml" exec -T redpanda rpk)

echo "==> Creating topics on ${BROKER}"
# name:partitions:retention_ms  — mirrors topics.ts. Compacted topics use cleanup.policy=compact.
declare -a TOPICS=(
  "chain.block.observed:12:21600000"
  "chain.deposit.detected:24:2592000000"
  "chain.deposit.confirmed:24:2592000000"
  "chain.reorg.detected:12:7776000000"
  "withdrawal.requested:24:2592000000"
  "withdrawal.signed:24:2592000000"
  "withdrawal.broadcast:24:2592000000"
  "withdrawal.confirmed:24:2592000000"
  "withdrawal.failed:24:7776000000"
  "signing.approval.granted:6:31536000000"
  "ledger.posting.recorded:12:-1"
  "platform.dlq:6:1209600000"
)

for spec in "${TOPICS[@]}"; do
  IFS=':' read -r name parts retention <<< "$spec"
  extra=()
  [ "$retention" != "-1" ] && extra+=(--topic-config "retention.ms=${retention}")
  [ "$retention" == "-1" ] && extra+=(--topic-config "cleanup.policy=compact")
  "${RPK[@]}" topic create "$name" -p "$parts" "${extra[@]}" 2>/dev/null \
    && echo "  created ${name} (p=${parts})" \
    || echo "  exists  ${name}"
done

echo "==> Seeding treasury/omnibus accounts in ledger-core"
# The ledger auto-provisions sys: accounts on first reference, but we pre-create
# the omnibus hot/cold + fee accounts so balance queries are warm.
for acct in '{"type":"OMNIBUS_HOT","owner":"TREASURY","asset":"ETH"}' \
            '{"type":"OMNIBUS_COLD","owner":"TREASURY","asset":"ETH"}' \
            '{"type":"FEE_INCOME","owner":"TREASURY","asset":"ETH"}' \
            '{"type":"OMNIBUS_HOT","owner":"TREASURY","asset":"BTC"}'; do
  curl -fsS -X POST "http://localhost:50051/v1/accounts" -d "$acct" >/dev/null \
    && echo "  seeded $acct" || echo "  (ledger-core not reachable; skipping $acct)"
done

echo "==> Seed complete."
