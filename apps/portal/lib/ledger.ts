import { config, ASSET, SCALE } from "./config";
import type { Money } from "./money";

export interface Balance { available: Money; reserved: Money; pendingIncoming: Money }
export interface Posting { accountId: string; amount: Money }

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${config.ledgerUrl}${path}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body), cache: "no-store",
  });
  if (!res.ok) throw new Error(`ledger ${path} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

export function provisionUser(userId: string): Promise<{ accountId: string }> {
  return post("/v1/accounts:provisionUser", { ownerId: userId, asset: ASSET, scale: SCALE });
}

export function getBalance(accountId: string): Promise<Balance> {
  return post("/v1/balances:get", { accountId });
}

/** A balanced multi-leg posting. `units` are signed minor units (credit +, debit −). */
export function postTransaction(idempotencyKey: string, reference: string, legs: { accountId: string; units: string }[], metadata: Record<string, string> = {}) {
  return post<{ transactionId: string; idempotentReplay: boolean }>("/v1/transactions:post", {
    idempotencyKey, reference,
    postings: legs.map((l) => ({ accountId: l.accountId, amount: { asset: ASSET, units: l.units, scale: SCALE } })),
    metadata,
  });
}

export const money = (units: string): Money => ({ asset: ASSET, units, scale: SCALE });
