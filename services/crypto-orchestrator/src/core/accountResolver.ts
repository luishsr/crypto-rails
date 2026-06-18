/**
 * Resolves a (userId, asset) pair to the ledger account id the saga must post
 * against. The ledger's proto has no CreateAccount — user wallets are provisioned
 * out-of-band at onboarding (ledger-core service.go: ProvisionUserAccount) — so
 * the orchestrator only ever LOOKS UP the id, never creates it. System/treasury
 * accounts, by contrast, use deterministic ids ("sys:HOT:ETH") and need no lookup.
 */
export interface AccountResolver {
  resolveUserAccount(userId: string, asset: string): Promise<string>;
}

/**
 * Deterministic resolver suitable for environments where account ids follow the
 * `acct:<userId>:<asset>` convention. A production deployment swaps this for a
 * Redis-cached lookup against the wallet/ledger service; the saga is unaffected
 * because it only sees the interface.
 */
export class DeterministicAccountResolver implements AccountResolver {
  async resolveUserAccount(userId: string, asset: string): Promise<string> {
    return `acct:${userId}:${asset}`;
  }
}
