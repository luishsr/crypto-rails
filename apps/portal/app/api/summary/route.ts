import { NextResponse } from "next/server";
import { sessionUser } from "@/lib/session";
import { getCustomer, activity } from "@/lib/store";
import { getBalance } from "@/lib/ledger";
import { getLoans, getPositions } from "@/lib/products";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const uid = sessionUser();
  if (!uid) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const customer = await getCustomer(uid);
  if (!customer) return NextResponse.json({ error: "unknown customer" }, { status: 404 });

  const [balance, loans, positions, recent] = await Promise.all([
    getBalance(customer.accountId),
    getLoans(uid),
    getPositions(uid),
    activity.list(uid, 8),
  ]);

  const openPositions = positions.filter((p) => p.status === "open");
  const activeLoans = loans.filter((l) => l.status === "active");
  const investedValue = openPositions.reduce((a, p) => a + BigInt(p.valueUnits), 0n);
  const loansOutstanding = activeLoans.reduce((a, l) => a + BigInt(l.outstandingUnits), 0n);
  const available = BigInt(balance.available.units);
  const netWorth = available + investedValue - loansOutstanding;

  return NextResponse.json({
    customer,
    balance,
    investedValueUnits: investedValue.toString(),
    loansOutstandingUnits: loansOutstanding.toString(),
    netWorthUnits: netWorth.toString(),
    counts: { positions: openPositions.length, loans: activeLoans.length },
    recent,
  });
}
