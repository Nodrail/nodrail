import "server-only";
import { z } from "zod";
import { seesWholeWorkspace } from "@/contracts/v1/access";
import type { RunConflictDto } from "@/contracts/v1/coordination";
import {
  RUN_OVERLAPS_LIMIT,
  type RunOverviewDto,
} from "@/contracts/v1/dashboard";
import type { RunSummaryDto } from "@/contracts/v1/runs";
import type { TelemetryBudgetStandingDto } from "@/contracts/v1/telemetry-budgets";
import {
  AppError,
  parseRows,
  requireCapability,
  type WorkspaceContext,
} from "@/server/db/context";
import {
  measuredUsage,
  standingDto,
  stateOf,
  telemetryLimits,
  usageWindow,
} from "@/server/modules/budgets/telemetry-usage";
import { SAME_PATH, shownRun } from "@/server/modules/coordination";
import { getRunSummary } from "@/server/modules/runs";
import { storedRunPolicy } from "@/server/modules/runs/policy";
import { installationPerson } from "@/server/modules/usage/sessions";
import { findEnvironment } from "@/server/modules/workspaces";
import { runGuardEvents } from "./guards";

/** The run as its extras find it: its environment, installation and key. */
type RunPlace = {
  environmentId: string;
  installationId: string;
  key: string;
  keyRef: string;
};

async function placeOf(
  context: WorkspaceContext,
  environmentId: string,
  runId: string,
): Promise<RunPlace> {
  const [row]: { installation_id: string; key: string; key_ref: string }[] =
    await context.manager.query(
      `SELECT installation_id, key, key_ref FROM nodrail.runs
       WHERE workspace_id = $1 AND environment_id = $2 AND id = $3`,
      [context.workspaceId, environmentId, runId],
    );
  if (!row) throw new AppError("NOT_FOUND");
  return {
    environmentId,
    installationId: row.installation_id,
    key: row.key,
    keyRef: row.key_ref,
  };
}

/**
 * Where each telemetry budget of the live version stands as it counts this
 * run, in the window the hook would read for it: the run on its own
 * installation, the person the installation acts for (or the machine), or
 * the environment. Read only: no window row is kept for a read. Budgets add
 * up every agent's usage, so, as on the Budgets page, only people who see
 * the whole workspace see them.
 */
async function runBudgets(
  context: WorkspaceContext,
  run: RunPlace,
): Promise<TelemetryBudgetStandingDto[]> {
  if (!seesWholeWorkspace(context.role)) return [];
  const limits = telemetryLimits(
    await storedRunPolicy(context, run.environmentId),
  );
  if (!limits.length) return [];
  const person = await installationPerson({
    manager: context.manager,
    workspaceId: context.workspaceId,
    installationId: run.installationId,
  });
  const [{ now }]: { now: Date }[] = await context.manager.query(
    "SELECT clock_timestamp() AS now",
  );
  const out: TelemetryBudgetStandingDto[] = [];
  for (const limit of limits) {
    const { budget } = limit;
    const { filter, counts, day } = usageWindow(budget, {
      workspaceId: context.workspaceId,
      environmentId: run.environmentId,
      installationId: run.installationId,
      runRef: run.keyRef,
      person,
      now,
    });
    const [total] = counts
      ? await measuredUsage(context.manager, budget, filter)
      : [];
    const used = total?.used ?? 0;
    const unpriced = total?.unpriced ?? 0;
    out.push(
      standingDto(
        limit,
        { used, unpriced, through: total?.through ?? null, day },
        // As the console shows budgets: any lever whose share is passed.
        stateOf(budget, used, () => true, unpriced),
      ),
    );
  }
  return out;
}

const overlapRow = z.object({
  run_ref: z.string(),
  run_key: z.string().nullable(),
  paths: z.number(),
});

/**
 * The other runs that touched a path this run touched, in the same
 * repository (by digest, so no path is ever known here): this run first in
 * each pair, the most shared paths first.
 */
async function runOverlaps(
  context: WorkspaceContext,
  run: RunPlace,
): Promise<RunConflictDto[]> {
  const rows = parseRows(
    overlapRow,
    await context.manager.query(
      `SELECT b.run_ref,
              (array_agg(r.key ORDER BY b.last_at DESC)
                 FILTER (WHERE r.key IS NOT NULL))[1] AS run_key,
              count(*)::int AS paths
       FROM nodrail.run_touches a
       JOIN nodrail.run_touches b ON ${SAME_PATH} AND b.run_ref <> a.run_ref
       LEFT JOIN nodrail.runs r ON r.workspace_id = b.workspace_id AND r.id = b.run_id
       WHERE a.workspace_id = $1 AND a.environment_id = $2 AND a.run_ref = $3
       GROUP BY b.run_ref
       ORDER BY count(*) DESC, b.run_ref
       LIMIT ${RUN_OVERLAPS_LIMIT}`,
      [context.workspaceId, run.environmentId, run.keyRef],
    ),
  );
  const self = shownRun(run.key, run.keyRef);
  return rows.map((row) => ({
    runs: [self, shownRun(row.run_key, row.run_ref)],
    paths: row.paths,
  }));
}

/**
 * The rest of a run's page, for its summary: its telemetry budgets, what
 * its loop guards did and the runs it overlaps.
 */
export async function runOverviewOf<Summary extends RunSummaryDto>(
  context: WorkspaceContext,
  environmentSlug: string,
  summary: Summary,
): Promise<Summary & RunOverviewDto> {
  requireCapability(context, "workspace:read");
  const environment = await findEnvironment(context, environmentSlug);
  const run = await placeOf(context, environment.id, summary.id);
  return {
    ...summary,
    budgets: await runBudgets(context, run),
    guards: await runGuardEvents(context, summary.id),
    overlaps: await runOverlaps(context, run),
  };
}

/**
 * `GET /runs/{id}/overview`: everything one run page shows but its
 * timeline. Hidden unless the database shows the run to this person.
 */
export async function getRunOverview(
  context: WorkspaceContext,
  environmentSlug: string,
  runId: string,
): Promise<RunOverviewDto> {
  const summary = await getRunSummary(context, environmentSlug, runId);
  return runOverviewOf(context, environmentSlug, summary);
}
