// A control plane from before issue keys refuses a decision or step whose
// run names an `issue`, as a field it doesn't know (INVALID_INPUT), and
// would never see that run. So such a refusal is tried once more without
// the issue, and when that goes through the sender remembers, for a day,
// to leave issues out up front: the control plane may be upgraded since.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** How long a control plane is taken not to know issues. */
export const NO_ISSUE_FOR_MS = 24 * 60 * 60 * 1000;
const FILE = "no-issue.json";

/** Whether the item names its run's issue. */
const hasIssue = (item: Record<string, unknown>) =>
  typeof (item.run as { issue?: unknown } | undefined)?.issue === "string";

/** Refused as invalid while naming its run's issue: worth a try without it. */
export const refusedForIssue = (item: Record<string, unknown>, code: unknown) =>
  code === "INVALID_INPUT" && hasIssue(item);

/** The item with no issue on its run; the same item when it has none. */
export function withoutIssue(item: Record<string, unknown>) {
  if (!hasIssue(item)) return item;
  const { issue: _issue, ...run } = item.run as Record<string, unknown>;
  return { ...item, run };
}

export type IssueMemory = { dropped: () => boolean; drop: () => void };

/** What the sender's folder remembers of it, until it runs out. */
export function issueMemory(
  folder: string,
  now: () => number = Date.now,
): IssueMemory {
  const file = join(folder, FILE);
  let until = 0;
  try {
    const kept = JSON.parse(readFileSync(file, "utf8")) as { until?: unknown };
    if (typeof kept.until === "number") until = kept.until;
  } catch {
    // Nothing remembered.
  }
  return {
    dropped: () => now() < until,
    drop: () => {
      if (now() < until) return;
      until = now() + NO_ISSUE_FOR_MS;
      try {
        writeFileSync(file, JSON.stringify({ until }));
      } catch {
        // Unremembered, the next batch is refused and resent once more.
      }
    },
  };
}
