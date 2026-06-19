"use client";

import { Card, PageTitle, Empty } from "@/components/ui";
import { ActivityRow } from "@/components/activity-row";
import { usePoll } from "@/lib/usePoll";
import type { Activity } from "@/lib/store";

export default function ActivityPage() {
  const { data } = usePoll<{ activity: Activity[] }>("/api/activity", 3000);
  const items = data?.activity ?? [];

  // group by day
  const groups = items.reduce<Record<string, Activity[]>>((acc, a) => {
    const day = new Date(a.ts).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
    (acc[day] ??= []).push(a);
    return acc;
  }, {});

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <PageTitle title="Activity" sub="Every movement on your account." />
      {items.length === 0 ? (
        <Card className="p-5"><Empty>No activity yet.</Empty></Card>
      ) : (
        Object.entries(groups).map(([day, rows]) => (
          <div key={day}>
            <div className="mb-2 px-1 text-xs font-medium uppercase tracking-wide text-faint">{day}</div>
            <Card className="px-5"><div className="divide-y divide-line">{rows.map((a) => <ActivityRow key={a.id} a={a} />)}</div></Card>
          </div>
        ))
      )}
    </div>
  );
}
