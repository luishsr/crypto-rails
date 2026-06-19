export interface Money {
  asset: string;
  units: string; // integer minor units, as a string
  scale: number;
}

export interface Balance {
  available: Money;
  reserved: Money;
  pendingIncoming: Money;
}

export interface UserRow {
  userId: string;
  asset: string;
  accountId: string;
  address: string; // deposit address
  derivationPath: string;
  createdAt: string;
}

export interface ServiceHealth {
  name: string;
  ok: boolean;
  kind: "sync" | "async";
  detail?: string;
}

export interface FeedEvent {
  topic: string;
  eventType: string;
  eventId: string;
  traceId: string;
  occurredAt: string;
  partitionKey: string;
  payload: Record<string, unknown>;
}
