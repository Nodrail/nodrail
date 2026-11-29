import "server-only";
import { z } from "zod";
import type { ActiveRunDto } from "@/contracts/v1/coordination";
import {
  DASHBOARD_LIST_LIMIT,
  DASHBOARD_OUTCOME_RANGE,
  type CountedDto,
  type OverviewDashboardDto,
  type StoppedRunDto,
  type StuckRunDto,
} from "@/contracts/v1/dashboard";
import {
  parseRows,
  requireCapability,
  type WorkspaceContext,
} from "@/server/db/context";
import {
  countActiveRuns,
  listActiveRuns,
  shownRun,
} from "@/server/modules/coordination";
import { outcomeTotals } from "@/server/modules/outcomes/reads";
import { stopColumns, stopRow, toStop } from "@/server/modules/stops/columns";
import { findEnvironment } from "@/server/modules/workspaces";
import { recentlyGuardedRuns } from "./guards";
import { spendToday } from "./spend";

export { getRunOverview, runOverviewOf } from "./run";

// One console (M6): the overview's dashboard. Each figure comes from the
// read behind the page it stands for (Insights' spend and outcomes, Live's
// active runs, a run's stop), through the same row level security, so a
// figure and its page agree. Counts are counted, never read off a list
// that is capped.

type ActiveCounts = OverviewDashboardDto["activeRuns"];

/**
 * Runs that need a look, the newest sign first: idle active runs, and runs
 * a loop guard denied a call of in the last hour. A run that is both is
 * listed once, with both reasons. The total counts every one: the idle
 * runs by count, not by the active list, which is capped.
 */
async function stuckRuns(
  context: WorkspaceContext,
  environmentId: string,
  active: ActiveRunDto[],
): Promise<{ stuck: CountedDto<StuckRunDto>; active: ActiveCounts }> {
  const guarded = await recentlyGuardedRuns(context, environmentId);
  const counts = await countActiveRuns(
    context,
    environmentId,
    guarded.map((row) => row.key_ref),
  );
  const stuck = new Map<string, StuckRunDto>();
  for (const run of active)
    if (run.activity.idle)
      stuck.set(run.runId ?? run.run, {
        run: run.run,
        runId: run.runId,
        reasons: ["idle"],
        guard: null,
        since: run.activity.lastCallAt,
      });
  for (const row of guarded) {
    const run = shownRun(row.key, row.key_ref);
    // An idle run whose sessions don't name the connected run yet is
    // listed by its name or digest: the same run, listed once.
    stuck.delete(run);
    stuck.delete(row.key_ref);
    stuck.set(row.run_id, {
      run,
      runId: row.run_id,
      reasons: counts.idleRefs.has(row.key_ref) ? ["idle", "guard"] : ["guard"],
      guard: row.guard,
      since: row.at.toISOString(),
    });
  }
  const runs = [...stuck.values()].sort(
    (a, b) =>
      (b.since ?? "").localeCompare(a.since ?? "") ||
      a.run.localeCompare(b.run),
  );
  const guardedOnly = guarded.filter(
    (row) => !counts.idleRefs.has(row.key_ref),
  ).length;
  return {
    stuck: {
      total: counts.idle + guardedOnly,
      runs: runs.slice(0, DASHBOARD_LIST_LIMIT),
    },
    active: { total: counts.total, idle: counts.idle },
  };
}

const stoppedRow = z.object({
  id: z.uuid(),
  key: z.string(),
  key_ref: z.string(),
  total: z.number(),
  ...stopRow,
});

/** Runs stopped now, by a person or a loop guard, the latest stop first. */
async function stoppedRuns(
  context: WorkspaceContext,
  environmentId: string,
): Promise<CountedDto<StoppedRunDto>> {
  const rows = parseRows(
    stoppedRow,
    await context.manager.query(
      `SELECT r.id, r.key, r.key_ref, count(*) OVER ()::int AS total,
              ${stopColumns}
       FROM nodrail.runs r
       WHERE r.workspace_id = $1 AND r.environment_id = $2
         AND r.stopped_at IS NOT NULL
       ORDER BY r.stopped_at DESC, r.id
       LIMIT ${DASHBOARD_LIST_LIMIT}`,
      [context.workspaceId, environmentId],
    ),
  );
  return {
    total: rows[0]?.total ?? 0,
    runs: rows.flatMap((row) => {
      const stop = toStop(row);
      return stop
        ? [{ run: shownRun(row.key, row.key_ref), runId: row.id, stop }]
        : [];
    }),
  };
}

/**
 * `GET /overview/dashboard`: spend today, cost per surviving PR over 30
 * days, active runs, stuck and stopped runs, and conflicts between active
 * runs, in one environment.
 */
export async function getOverviewDashboard(
  context: WorkspaceContext,
  environmentSlug: string,
): Promise<OverviewDashboardDto> {
  requireCapability(context, "workspace:read");
  const environment = await findEnvironment(context, environmentSlug);
  const live = await listActiveRuns(context, environmentSlug);
  const { stuck, active } = await stuckRuns(context, environment.id, live.runs);
  const outcomes = await outcomeTotals(
    context,
    environment.id,
    DASHBOARD_OUTCOME_RANGE,
  );
  return {
    spendToday: await spendToday(context, environment.id),
    costPerSurvivingPr: {
      range: DASHBOARD_OUTCOME_RANGE,
      costUsd: outcomes.costPerSurvivingUsd,
      merged: outcomes.merged,
      surviving: outcomes.surviving,
    },
    activeRuns: active,
    stuckRuns: stuck,
    stoppedRuns: await stoppedRuns(context, environment.id),
    conflicts: live.conflicts,
  };
}
