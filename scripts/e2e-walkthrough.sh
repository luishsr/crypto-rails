#!/usr/bin/env bash
# A narrated end-to-end walkthrough of the two core flows against the running
# stack. It exercises the local HTTP shims (the same handlers that sit behind
# gRPC in production) so you can watch value cross from chain to ledger and back.
#
#   Flow 1: deposit  — chain fact -> pending credit -> finalized spendable balance
#   Flow 2: withdraw — reserve -> sign -> broadcast -> commit reservation
#
# Run after `make up && make seed`.
set -euo pipefail

LEDGER="http://localhost:50051"
WALLET="http://localhost:50054"
USER="user_01HZX"
ASSET="ETH"

say()  { printf "\n\033[1;36m== %s\033[0m\n" "$*"; }
post() { curl -fsS -X POST "$1" -H 'content-type: application/json' -d "$2"; echo; }

say "1. Allocate a deposit address for ${USER}"
ADDR_JSON=$(post "${WALLET}/v1/derive" "{\"userId\":\"${USER}\",\"chain\":\"ethereum\",\"asset\":\"${ASSET}\"}")
echo "   -> ${ADDR_JSON}"

say "2. Open the user's wallet account in the ledger"
ACCT_JSON=$(post "${LEDGER}/v1/accounts" "{\"type\":\"USER_WALLET\",\"owner\":\"${USER}\",\"asset\":\"${ASSET}\"}")
ACCT_ID=$(echo "$ACCT_JSON" | sed -E 's/.*"id":"([^"]+)".*/\1/')
echo "   -> account ${ACCT_ID}"

say "3. DEPOSIT detected (chain.deposit.detected): credit pending_incoming"
# 1 ETH = 1e18 wei. Two-phase: detected => pending, not yet spendable.
post "${LEDGER}/v1/transactions" "$(cat <<JSON
{ "idempotencyKey": "deposit:0xabc123:0:detected",
  "reference": "deposit:0xabc123:logIndex=0",
  "postings": [
    {"accountId": "sys:PENDING:${ASSET}", "amount": {"asset":"${ASSET}","units":"-1000000000000000000","scale":18}},
    {"accountId": "${ACCT_ID}",           "amount": {"asset":"${ASSET}","units":"1000000000000000000","scale":18}}
  ],
  "metadata": {"chain":"ethereum","txHash":"0xabc123","confirmations":"1","state":"pending"} }
JSON
)"

say "4. Replaying the SAME event is a no-op (idempotency / at-least-once)"
post "${LEDGER}/v1/transactions" "$(cat <<JSON
{ "idempotencyKey": "deposit:0xabc123:0:detected",
  "reference": "deposit:0xabc123:logIndex=0",
  "postings": [
    {"accountId": "sys:PENDING:${ASSET}", "amount": {"asset":"${ASSET}","units":"-1000000000000000000","scale":18}},
    {"accountId": "${ACCT_ID}",           "amount": {"asset":"${ASSET}","units":"1000000000000000000","scale":18}}
  ] }
JSON
)"
echo "   (note: idempotentReplay=true, same transactionId — balance unchanged)"

say "5. Check balance"
post "${LEDGER}/v1/balance" "{\"accountId\":\"${ACCT_ID}\"}"

say "6. WITHDRAW 0.4 ETH — two-phase reserve (principal + max network fee)"
RES_JSON=$(post "${LEDGER}/v1/reserve" "$(cat <<JSON
{ "idempotencyKey": "wd_77:reserve",
  "userAccountId": "${ACCT_ID}",
  "amount":        {"asset":"${ASSET}","units":"400000000000000000","scale":18},
  "maxNetworkFee": {"asset":"${ASSET}","units":"20000000000000000","scale":18} }
JSON
)")
RES_ID=$(echo "$RES_JSON" | sed -E 's/.*"reservationId":"([^"]+)".*/\1/')
echo "   -> reservation ${RES_ID} (balance now shows reserved; cannot be double-spent)"

say "7. ...sign (signing-service, tier by amount) + broadcast (node-gateway)..."
echo "   (omitted here; see services/crypto-orchestrator saga)"

say "8. Confirmed on chain: COMMIT the reservation with the real fee"
post "${LEDGER}/v1/commit" "$(cat <<JSON
{ "reservationId": "${RES_ID}",
  "actualNetworkFee": {"asset":"${ASSET}","units":"12000000000000000","scale":18},
  "settlementReference": "0xdef456" }
JSON
)"

say "9. Final balance (principal + actual fee debited; fee overage refunded)"
post "${LEDGER}/v1/balance" "{\"accountId\":\"${ACCT_ID}\"}"

say "Walkthrough complete — value crossed chain -> ledger -> chain, double-entry balanced at every step."
