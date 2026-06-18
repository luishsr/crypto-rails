/**
 * Confirmation arithmetic, isolated and pure. A block at height `blockNumber`
 * has, when the tip is at `tipNumber`, exactly `tipNumber - blockNumber + 1`
 * confirmations (the block confirms itself). Kept as a tiny function so the
 * off-by-one lives in exactly one place and is unit-checkable.
 */
export function confirmationsOf(blockNumber: number, tipNumber: number): number {
  return Math.max(0, tipNumber - blockNumber + 1);
}

export function isFinal(blockNumber: number, tipNumber: number, requiredConfirmations: number): boolean {
  return confirmationsOf(blockNumber, tipNumber) >= requiredConfirmations;
}
