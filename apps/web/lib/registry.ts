import type { UserRow } from "./types";

/**
 * In-memory registry of users created through the console. The ledger's API has
 * no "list accounts" call (accounts are provisioned out-of-band), so the console
 * remembers the users it created here. A module-level singleton survives across
 * requests within the single web instance — sufficient for an operations demo;
 * a production console would back this with the onboarding service.
 */
const g = globalThis as unknown as { __crUsers?: Map<string, UserRow> };
const users: Map<string, UserRow> = (g.__crUsers ??= new Map());

export function addUser(row: UserRow): void {
  users.set(row.userId, row);
}

export function listUsers(): UserRow[] {
  return [...users.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

export function getUser(userId: string): UserRow | undefined {
  return users.get(userId);
}

export function userCount(): number {
  return users.size;
}
