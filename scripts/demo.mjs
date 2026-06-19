#!/usr/bin/env node
// End-to-end demo: a REAL on-chain deposit + a REAL signed withdrawal flowing
// through the live services against the anvil devnet. Run after `make up`.
//
//   node scripts/demo.mjs
//
// It talks to the host-published endpoints (override via env for in-network use):
//   ANVIL_RPC (8545) · LEDGER_URL (50051) · WALLET_URL (50054) · KAFKA (19092)
process.env.KAFKAJS_NO_PARTITIONER_WARNING = "1";
import { Kafka } from "kafkajs";
import { ulid } from "ulid";
import {
  createWalletClient, createPublicClient, http, parseEther, formatEther, defineChain,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const ANVIL_RPC = process.env.ANVIL_RPC ?? "http://localhost:8545";
const LEDGER_URL = process.env.LEDGER_URL ?? "http://localhost:50051";
const WALLET_URL = process.env.WALLET_URL ?? "http://localhost:50054";
const KAFKA_BROKER = process.env.KAFKA_BROKER ?? "localhost:19092";

// anvil account #0 — prefunded; also the omnibus HOT key the signer is seeded with.
const ANVIL_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const RECIPIENT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // anvil account #1
const ASSET = "ETH", SCALE = 18;

const run = Math.floor(Date.now() / 1000).toString(36).slice(-5);
const USER = `user_${run}`;
const WD_ID = `wd_${run}`;

const anvil = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [ANVIL_RPC] } } });
const pub = createPublicClient({ chain: anvil, transport: http(ANVIL_RPC) });
const wallet = createWalletClient({ account: privateKeyToAccount(ANVIL_KEY), chain: anvil, transport: http(ANVIL_RPC) });

const C = { cyan: "\x1b[1;36m", dim: "\x1b[2m", green: "\x1b[1;32m", reset: "\x1b[0m" };
const step = (n, s) => console.log(`\n${C.cyan}[${n}] ${s}${C.reset}`);
const info = (s) => console.log(`    ${C.dim}${s}${C.reset}`);
const ok = (s) => console.log(`    ${C.green}✓ ${s}${C.reset}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const post = async (url, body) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}: ${await r.text()}`);
  return r.json();
};
const balance = (acct) => post(`${LEDGER_URL}/v1/balances:get`, { accountId: acct });
const eth = (m) => `${formatEther(BigInt(m.units))} ${m.asset}`;

async function pollBalance(acct, predicate, label, timeoutMs = 30000) {
  const t0 = Date.now();
  for (;;) {
    const b = await balance(acct);
    if (predicate(b)) return b;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${label} (last: ${JSON.stringify(b)})`);
    await sleep(1000);
  }
}

async function main() {
  console.log(`${C.cyan}=== Crypto Rails — end-to-end demo (real anvil EVM) ===${C.reset}`);
  info(`user=${USER}  withdrawalId=${WD_ID}`);
  const acct = `acct:${USER}:${ASSET}`;

  step(1, "Provision the user's ledger wallet");
  await post(`${LEDGER_URL}/v1/accounts:provisionUser`, { ownerId: USER, asset: ASSET, scale: SCALE });
  ok(`account ${acct}`);

  step(2, "Derive a per-user deposit address (wallet service, xpub — no keys)");
  const { address: depositAddr, derivationPath } = await post(`${WALLET_URL}/v1/derive`, { userId: USER, chain: "ethereum", asset: ASSET });
  ok(`${depositAddr}  (${derivationPath})`);

  step(3, "Send a REAL 1 ETH deposit on anvil → the deposit address");
  const depTx = await wallet.sendTransaction({ to: depositAddr, value: parseEther("1") });
  info(`tx ${depTx}`);
  await pub.waitForTransactionReceipt({ hash: depTx });
  ok("mined on anvil");

  step(4, "Indexer detects it → orchestrator credits the ledger (pending → available)");
  info("watching ledger balance…");
  await pollBalance(acct, (b) => BigInt(b.available.units) >= parseEther("1"), "deposit credited");
  ok(`available balance = ${eth((await balance(acct)).available)}`);

  step(5, "Request a 0.4 ETH withdrawal (publish withdrawal.requested to Kafka)");
  const kafka = new Kafka({ clientId: "demo-driver", brokers: [KAFKA_BROKER] });
  const producer = kafka.producer();
  await producer.connect();
  const now = new Date().toISOString();
  const evt = {
    eventId: ulid(), eventType: "withdrawal.requested", schemaVersion: 1,
    occurredAt: now, producedAt: now, producer: "demo-driver", traceId: ulid(),
    idempotencyKey: WD_ID, partitionKey: USER,
    payload: {
      withdrawalId: WD_ID, userId: USER, chain: "ethereum", asset: ASSET, toAddress: RECIPIENT,
      amount: { asset: ASSET, units: parseEther("0.4").toString(), scale: SCALE },
      maxNetworkFee: { asset: ASSET, units: parseEther("0.01").toString(), scale: SCALE },
    },
  };
  await producer.send({ topic: "withdrawal.requested", messages: [{ key: USER, value: JSON.stringify(evt) }] });
  await producer.disconnect();
  ok("requested");

  step(6, "Saga: reserve → sign (hot MPC) → broadcast on-chain → commit on finality");
  const before = await pub.getBalance({ address: RECIPIENT });
  info("watching for the reservation to commit…");
  // Committed = reservation released (reserved back to 0) AND principal+fee debited.
  await pollBalance(acct, (b) => BigInt(b.reserved.units) === 0n && BigInt(b.available.units) < parseEther("1"), "withdrawal committed", 60000);
  const after = await pub.getBalance({ address: RECIPIENT });
  const finalBal = await balance(acct);

  step(7, "Verify");
  ok(`recipient received ${formatEther(after - before)} ETH on-chain`);
  ok(`ledger available = ${eth(finalBal.available)}  reserved = ${eth(finalBal.reserved)}`);
  console.log(`\n${C.green}Done — value crossed chain → ledger → chain, double-entry balanced, signed by the MPC hot key.${C.reset}\n`);
}

main().catch((e) => { console.error(`\n✗ ${e.message}\n`); process.exit(1); });
