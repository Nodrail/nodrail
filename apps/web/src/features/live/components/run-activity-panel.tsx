import { Card, FactList } from "@/components/app/card";
import { StatusBadge } from "@/components/app/status-badge";
import type { RunActivityDto } from "@/contracts/v1/coordination";
import { formatUtc, timeAgo } from "@/lib/time";
import { activityLooks } from "../presentation";

/** One run's live sessions now, or that none works in it. */
export function RunActivityPanel({
  activity,
}: {
  activity: RunActivityDto | null;
}) {
  if (!activity)
    return (
      <Card
        title="Live"
        description="Sessions working in this run now, from the hook's heartbeats."
      >
        <p className="text-sm text-muted-foreground">
          No session is working in this run now.
        </p>
      </Card>
    );
  const looks = activityLooks(activity);
  return (
    <Card
      title="Live"
      description="Sessions working in this run now, from the hook's heartbeats."
    >
      <FactList
        facts={[
          {
            label: "State",
            value: <StatusBadge tone={looks.tone}>{looks.label}</StatusBadge>,
          },
          { label: "Sessions", value: String(activity.sessions) },
          {
            label: "Last tool call",
            value: activity.lastCallAt
              ? timeAgo(activity.lastCallAt)
              : "None yet",
          },
          {
            label: "Active until",
            value: formatUtc(activity.leaseExpiresAt),
          },
        ]}
      />
    </Card>
  );
}
