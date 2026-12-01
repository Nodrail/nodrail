import "server-only";
import type { OverviewDashboardDto } from "@/contracts/v1/dashboard";
import type { WorkspaceContext } from "@/server/db/context";
import { emptyUsage, usageBy, visible } from "@/server/modules/usage/reads";

/**
 * Measured spend in the environment since midnight UTC, through
 * effectiveUsage() so nothing is counted twice. A person who doesn't see
 * the whole workspace sees only their own, as Insights shows it.
 *
 * A point counts in the window its end falls in, as in Insights' spend and
 * telemetry budgets' day windows, so the figures agree. A point is never
 * split: an event's window is one moment; a delta counter's covers the
 * export interval (a minute by default), so one that straddles midnight
 * counts in full today; a cumulative total counts in full while its latest
 * export is today, even the part spent before midnight. Filtering on the
 * window's start instead would drop a cumulative series started yesterday
 * altogether, and disagree with Insights.
 */
export async function spendToday(
  context: WorkspaceContext,
  environmentId: string,
): Promise<OverviewDashboardDto["spendToday"]> {
  const [{ since }]: { since: Date }[] = await context.manager.query(
    `SELECT date_trunc('day', clock_timestamp(), 'UTC') AS since`,
  );
  const scope = visible(context, 4);
  const usage = await usageBy(
    context,
    "''",
    `p.workspace_id = $1 AND p.environment_id = $2
     AND p.window_end >= $3 AND ${scope.where}`,
    [context.workspaceId, environmentId, since, ...scope.params],
  );
  const { costUsd, estimatedCostUsd, unpricedTokens, tokens, measuredThrough } =
    usage.get("") ?? emptyUsage();
  return {
    since: since.toISOString(),
    costUsd,
    estimatedCostUsd,
    unpricedTokens,
    tokens,
    measuredThrough,
  };
}
