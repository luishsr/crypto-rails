"use client";

import { Select, Label } from "./controls";
import { usePoll } from "@/lib/usePoll";
import type { UserRow } from "@/lib/types";

export function UserPicker({ value, onChange, label = "Customer" }: {
  value: string; onChange: (id: string) => void; label?: string;
}) {
  const { data } = usePoll<{ users: UserRow[] }>("/api/users", 5000);
  const users = data?.users ?? [];
  return (
    <div>
      <Label>{label}</Label>
      <Select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{users.length ? "Select a customer…" : "No accounts — create one first"}</option>
        {users.map((u) => <option key={u.userId} value={u.userId}>{u.userId}</option>)}
      </Select>
    </div>
  );
}
