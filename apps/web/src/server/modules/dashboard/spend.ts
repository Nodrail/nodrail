import "server-only";
import type { OverviewDashboardDto } from "@/contracts/v1/dashboard";
import type { WorkspaceContext } from "@/server/db/context";
import { emptyUsage, usageBy, visible } from "@/server/modules/usage/reads";

/**
 * Measured spend in the environment since midnight UTC, through
 * effectiveUsage() so nothing is counted twice. A person who doesn't see
 * the whole workspace sees only their own, as Insights shows it.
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
  const { costUsd, tokens, measuredThrough } = usage.get("") ?? emptyUsage();
  return { since: since.toISOString(), costUsd, tokens, measuredThrough };
}
