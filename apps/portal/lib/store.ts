import { redis } from "./redis";

// ---- Customer profiles ----------------------------------------------------
export interface Customer {
  userId: string;
  displayName: string;
  accountId: string;
  address: string;
  derivationPath: string;
  createdAt: string;
}

export async function saveCustomer(c: Customer): Promise<void> {
  const r = redis();
  await r.set(`portal:user:${c.userId}`, JSON.stringify(c));
  await r.sadd("portal:users", c.userId);
}
export async function getCustomer(userId: string): Promise<Customer | null> {
  const s = await redis().get(`portal:user:${userId}`);
  return s ? (JSON.parse(s) as Customer) : null;
}
export async function listCustomers(): Promise<Customer[]> {
  const ids = await redis().smembers("portal:users");
  const rows = await Promise.all(ids.map((id) => getCustomer(id)));
  return rows.filter((x): x is Customer => !!x);
}

// ---- Loans ----------------------------------------------------------------
export interface Loan {
  id: string;
  userId: string;
  principalUnits: string;
  aprBps: number; // annual rate in basis points (e.g. 1200 = 12%)
  termMonths: number;
  openedAt: string;
  principalRepaidUnits: string;
  interestRepaidUnits: string;
  status: "active" | "repaid";
  closedAt?: string; // freezes interest accrual once fully repaid
}

// ---- Savings / investment positions ---------------------------------------
export interface Position {
  id: string;
  userId: string;
  product: string; // product key
  principalUnits: string;
  apyBps: number;
  openedAt: string;
  status: "open" | "closed";
  closedAt?: string;
}

// ---- Activity feed --------------------------------------------------------
export interface Activity {
  id: string;
  ts: string;
  kind: "deposit" | "withdraw" | "pay_out" | "pay_in" | "loan_out" | "loan_repay" | "save" | "redeem" | "interest";
  title: string;
  detail?: string;
  amountUnits: string; // signed: positive = money in, negative = money out
}

async function pushJsonList(key: string, id: string, value: object) {
  await redis().rpush(key, JSON.stringify({ id, ...value }));
}
async function readJsonList<T>(key: string): Promise<T[]> {
  const items = await redis().lrange(key, 0, -1);
  return items.map((s) => JSON.parse(s) as T);
}

export const loans = {
  add: (l: Loan) => pushJsonList(`portal:loans:${l.userId}`, l.id, l),
  list: (userId: string) => readJsonList<Loan>(`portal:loans:${userId}`),
  async update(userId: string, loan: Loan) {
    const key = `portal:loans:${userId}`;
    const all = await loans.list(userId);
    const idx = all.findIndex((x) => x.id === loan.id);
    if (idx >= 0) { await redis().lset(key, idx, JSON.stringify(loan)); }
  },
};

export const positions = {
  add: (p: Position) => pushJsonList(`portal:pos:${p.userId}`, p.id, p),
  list: (userId: string) => readJsonList<Position>(`portal:pos:${userId}`),
  async update(userId: string, pos: Position) {
    const key = `portal:pos:${userId}`;
    const all = await positions.list(userId);
    const idx = all.findIndex((x) => x.id === pos.id);
    if (idx >= 0) { await redis().lset(key, idx, JSON.stringify(pos)); }
  },
};

export const activity = {
  async add(userId: string, a: Activity) { await redis().lpush(`portal:activity:${userId}`, JSON.stringify(a)); },
  async list(userId: string, n = 40): Promise<Activity[]> {
    const items = await redis().lrange(`portal:activity:${userId}`, 0, n - 1);
    return items.map((s) => JSON.parse(s) as Activity);
  },
};
