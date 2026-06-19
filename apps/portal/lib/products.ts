import { ulid } from "ulid";
import { getBalance, postTransaction } from "./ledger";
import { POOL, INTEREST, SECONDS_PER_YEAR_DEMO, userAccount } from "./config";
import { loans, positions, activity, type Loan, type Position } from "./store";

// ---- Investment / savings catalogue ---------------------------------------
export interface Product {
  key: string;
  name: string;
  category: "savings" | "staking" | "fund";
  apyBps: number;
  blurb: string;
  risk: "none" | "low" | "medium";
}
export const PRODUCTS: Product[] = [
  { key: "savings", name: "Easy-access Savings", category: "savings", apyBps: 450, blurb: "Earn daily interest, withdraw anytime.", risk: "none" },
  { key: "staking", name: "ETH Staking", category: "staking", apyBps: 680, blurb: "Network staking rewards on your ETH.", risk: "low" },
  { key: "growth", name: "Growth Fund", category: "fund", apyBps: 1120, blurb: "Diversified DeFi yield — higher target return.", risk: "medium" },
];
export const productByKey = (k: string) => PRODUCTS.find((p) => p.key === k);

// ---- Accrual --------------------------------------------------------------
/** Simple-interest accrual in minor units, demo-accelerated. */
export function accrue(principalUnits: string, rateBps: number, fromIso: string, toIso?: string): bigint {
  const from = new Date(fromIso).getTime();
  const to = toIso ? new Date(toIso).getTime() : Date.now();
  const elapsedSec = BigInt(Math.max(0, Math.floor((to - from) / 1000)));
  // interest = principal * (rateBps/10000) * (elapsedSec / SECONDS_PER_YEAR_DEMO)
  return (BigInt(principalUnits) * BigInt(rateBps) * elapsedSec) / (10000n * BigInt(SECONDS_PER_YEAR_DEMO));
}

const neg = (u: string | bigint) => (u.toString().startsWith("-") ? u.toString().slice(1) : "-" + u.toString());

async function requireFunds(userId: string, units: string) {
  const bal = await getBalance(userAccount(userId));
  if (BigInt(bal.available.units) < BigInt(units)) throw new Error("Insufficient available balance");
}

// ---- Loans ----------------------------------------------------------------
export async function applyLoan(userId: string, principalUnits: string, aprBps: number, termMonths: number): Promise<Loan> {
  const id = `ln_${ulid().slice(-10).toLowerCase()}`;
  // Disburse: credit the customer, debit the lending pool (pool goes negative = lent out).
  await postTransaction(`loan:${id}:disburse`, `loan disbursement ${id}`, [
    { accountId: userAccount(userId), units: principalUnits },
    { accountId: POOL, units: neg(principalUnits) },
  ], { product: "loan", loanId: id });
  const loan: Loan = { id, userId, principalUnits, aprBps, termMonths, openedAt: new Date().toISOString(), principalRepaidUnits: "0", interestRepaidUnits: "0", status: "active" };
  await loans.add(loan);
  await activity.add(userId, { id: ulid(), ts: loan.openedAt, kind: "loan_out", title: "Loan disbursed", detail: `${(aprBps / 100).toFixed(1)}% APR · ${termMonths}mo`, amountUnits: principalUnits });
  return loan;
}

export interface LoanView extends Loan { accruedInterestUnits: string; outstandingUnits: string }
export function viewLoan(l: Loan): LoanView {
  const accrued = accrue(l.principalUnits, l.aprBps, l.openedAt, l.closedAt);
  const outstandingPrincipal = BigInt(l.principalUnits) - BigInt(l.principalRepaidUnits);
  const unpaidInterest = accrued - BigInt(l.interestRepaidUnits);
  const outstanding = outstandingPrincipal + (unpaidInterest > 0n ? unpaidInterest : 0n);
  return { ...l, accruedInterestUnits: accrued.toString(), outstandingUnits: (outstanding > 0n ? outstanding : 0n).toString() };
}

export async function getLoans(userId: string): Promise<LoanView[]> {
  return (await loans.list(userId)).map(viewLoan);
}

export async function repayLoan(userId: string, loanId: string, amountUnits: string): Promise<void> {
  const all = await loans.list(userId);
  const loan = all.find((l) => l.id === loanId);
  if (!loan || loan.status === "repaid") throw new Error("Loan not found or already repaid");

  const v = viewLoan(loan);
  let pay = BigInt(amountUnits);
  if (pay > BigInt(v.outstandingUnits)) pay = BigInt(v.outstandingUnits); // never overpay
  await requireFunds(userId, pay.toString()); // check funds against the capped amount
  const unpaidInterest = BigInt(v.accruedInterestUnits) - BigInt(loan.interestRepaidUnits);
  const interestPortion = pay < unpaidInterest ? pay : (unpaidInterest > 0n ? unpaidInterest : 0n);
  const principalPortion = pay - interestPortion;

  // Customer pays `pay`: principal back to the pool, interest to bank income.
  await postTransaction(`loan:${loanId}:repay:${ulid().slice(-8)}`, `loan repayment ${loanId}`, [
    { accountId: userAccount(userId), units: neg(pay) },
    { accountId: POOL, units: principalPortion.toString() },
    { accountId: INTEREST, units: interestPortion.toString() },
  ], { product: "loan", loanId });

  loan.principalRepaidUnits = (BigInt(loan.principalRepaidUnits) + principalPortion).toString();
  loan.interestRepaidUnits = (BigInt(loan.interestRepaidUnits) + interestPortion).toString();
  if (BigInt(loan.principalRepaidUnits) >= BigInt(loan.principalUnits)) { loan.status = "repaid"; loan.closedAt = new Date().toISOString(); }
  await loans.update(userId, loan);
  await activity.add(userId, { id: ulid(), ts: new Date().toISOString(), kind: "loan_repay", title: "Loan repayment", detail: loan.status === "repaid" ? "loan fully repaid" : undefined, amountUnits: neg(pay) });
}

// ---- Savings / investments ------------------------------------------------
export async function openPosition(userId: string, productKey: string, amountUnits: string): Promise<Position> {
  const product = productByKey(productKey);
  if (!product) throw new Error("Unknown product");
  await requireFunds(userId, amountUnits);
  const id = `ps_${ulid().slice(-10).toLowerCase()}`;
  // Move funds from the wallet into the product pool.
  await postTransaction(`pos:${id}:open`, `${product.name} deposit`, [
    { accountId: userAccount(userId), units: neg(amountUnits) },
    { accountId: POOL, units: amountUnits },
  ], { product: productKey, positionId: id });
  const pos: Position = { id, userId, product: productKey, principalUnits: amountUnits, apyBps: product.apyBps, openedAt: new Date().toISOString(), status: "open" };
  await positions.add(pos);
  await activity.add(userId, { id: ulid(), ts: pos.openedAt, kind: "save", title: `Invested · ${product.name}`, detail: `${(product.apyBps / 100).toFixed(2)}% APY`, amountUnits: neg(amountUnits) });
  return pos;
}

export interface PositionView extends Position { yieldUnits: string; valueUnits: string; name: string }
export function viewPosition(p: Position): PositionView {
  const product = productByKey(p.product);
  const y = accrue(p.principalUnits, p.apyBps, p.openedAt, p.closedAt);
  return { ...p, yieldUnits: y.toString(), valueUnits: (BigInt(p.principalUnits) + y).toString(), name: product?.name ?? p.product };
}

export async function getPositions(userId: string): Promise<PositionView[]> {
  return (await positions.list(userId)).map(viewPosition);
}

export async function redeemPosition(userId: string, positionId: string): Promise<void> {
  const all = await positions.list(userId);
  const pos = all.find((p) => p.id === positionId);
  if (!pos || pos.status === "closed") throw new Error("Position not found or already closed");
  const v = viewPosition(pos);
  // Return principal from the pool + pay accrued yield from bank income.
  await postTransaction(`pos:${positionId}:redeem`, `${v.name} redemption`, [
    { accountId: userAccount(userId), units: v.valueUnits },
    { accountId: POOL, units: neg(pos.principalUnits) },
    { accountId: INTEREST, units: neg(v.yieldUnits) },
  ], { product: pos.product, positionId });
  pos.status = "closed"; pos.closedAt = new Date().toISOString();
  await positions.update(userId, pos);
  await activity.add(userId, { id: ulid(), ts: pos.closedAt, kind: "redeem", title: `Redeemed · ${v.name}`, detail: `incl. ${(Number(BigInt(v.yieldUnits)) / 1e18).toFixed(6)} ETH yield`, amountUnits: v.valueUnits });
}

// ---- Payments (internal P2P) ----------------------------------------------
export async function payInternal(fromUser: string, toUser: string, amountUnits: string, note: string): Promise<void> {
  if (fromUser === toUser) throw new Error("Cannot pay yourself");
  await requireFunds(fromUser, amountUnits);
  const ref = `pay:${ulid().slice(-10).toLowerCase()}`;
  await postTransaction(ref, note || `payment to ${toUser}`, [
    { accountId: userAccount(fromUser), units: neg(amountUnits) },
    { accountId: userAccount(toUser), units: amountUnits },
  ], { kind: "internal_payment", to: toUser });
  const ts = new Date().toISOString();
  await activity.add(fromUser, { id: ulid(), ts, kind: "pay_out", title: `Payment to ${toUser}`, detail: note || undefined, amountUnits: neg(amountUnits) });
  await activity.add(toUser, { id: ulid(), ts, kind: "pay_in", title: `Payment from ${fromUser}`, detail: note || undefined, amountUnits });
}
