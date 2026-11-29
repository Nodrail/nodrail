import "server-only";
import type { TelemetryBudget } from "@nodrail/sdk";
import type { TelemetryBudgetStandingDto } from "@/contracts/v1/telemetry-budgets";
import type { WorkspaceContext } from "@/server/db/context";
import type { RunPolicy } from "@/server/modules/runs/history";
import {
  dayOf,
  MACHINE_KEY,
  measuredUsage,
  stateOf,
  telemetryLimits,
  type UsageFilter,
  type UsageGroup,
} from "./telemetry-usage";

// Where the live version's telemetry budgets stand, as the console's
// Budgets page shows them: the environment's window, each person's, and each
// run that measured usage in the last day. Read from the measured usage
// itself, through effectiveUsage(), like the hook's standing.

/** Runs shown per budget: those with measured usage this recently. */
const RECENT_HOURS = 24;
/** Most windows shown per budget, most used first. */
const PER_BUDGET = 20;

/** How a budget's windows are grouped, and whether runs are its windows. */
function groupOf(budget: TelemetryBudget): {
  group: UsageGroup;
  runs: boolean;
} {
  if (budget.across === "environment")
    return {
      group: budget.per === "run" ? "run" : "none",
      runs: budget.per === "run",
    };
  if (budget.across === "person")
    return {
      group: budget.per === "run" ? "person-run" : "person",
      runs: budget.per === "run",
    };
  return { group: "installation-run", runs: true };
}

/** Run key hashes with measured usage in the last day: the runs worth showing. */
async function recentRuns(context: WorkspaceContext, environmentId: string) {
  const rows: { run_ref: string }[] = await context.manager.query(
    `SELECT DISTINCT p.run_ref FROM nodrail.usage_points p
     WHERE p.workspace_id = $1 AND p.environment_id = $2
       AND p.run_ref IS NOT NULL
       AND p.window_end > clock_timestamp() - make_interval(hours => $3)`,
    [context.workspaceId, environmentId, RECENT_HOURS],
  );
  return rows.map((row) => row.run_ref);
}

/**
 * Names for what each window counts: a connected run's key, a person's
 * name, or the machine whose usage counts as its own (it acts for nobody).
 */
async function labels(context: WorkspaceContext, environmentId: string) {
  const runs: { key_ref: string; key: string }[] = await context.manager.query(
    `SELECT DISTINCT ON (key_ref) key_ref, key FROM nodrail.runs
     WHERE workspace_id = $1 AND environment_id = $2
     ORDER BY key_ref, created_at DESC`,
    [context.workspaceId, environmentId],
  );
  const people: { user_id: string; display_name: string }[] =
    await context.manager.query(
      `SELECT m.user_id, u.display_name FROM nodrail.workspace_memberships m
       JOIN nodrail.users u ON u.id = m.user_id
       WHERE m.workspace_id = $1`,
      [context.workspaceId],
    );
  const machines: { id: string; name: string }[] = await context.manager.query(
    `SELECT id::text, name FROM nodrail.installations WHERE workspace_id = $1`,
    [context.workspaceId],
  );
  const runKeys = new Map(runs.map((row) => [row.key_ref, row.key]));
  const names = new Map(people.map((row) => [row.user_id, row.display_name]));
  const machineNames = new Map(machines.map((row) => [row.id, row.name]));
  const run = (ref: string) => runKeys.get(ref) ?? `run ${ref.slice(0, 8)}`;
  const who = (key: string) =>
    key.startsWith(MACHINE_KEY)
      ? `Machine ${machineNames.get(key.slice(MACHINE_KEY.length)) ?? "no longer enrolled"}, acting for nobody`
      : (names.get(key) ?? "A former member");
  return (group: UsageGroup, key: string | null): string | null => {
    if (key === null) return null;
    const [first = "", ref = ""] = key.split("/");
    if (group === "run") return run(key);
    if (group === "person") return who(key);
    if (group === "person-run") return `${who(first)} · ${run(ref)}`;
    return run(ref);
  };
}

/**
 * Each telemetry budget of the live version and where it stands: one entry
 * per window with measured usage (most used first), or one with nothing
 * used yet. Windows add up every agent's usage, so, as with numeric
 * budgets' windows, only admins and policy managers see them.
 */
export async function telemetryStatus(
  context: WorkspaceContext,
  environmentId: string,
  policy: RunPolicy | null,
): Promise<TelemetryBudgetStandingDto[]> {
  const limits = telemetryLimits(policy);
  if (!limits.length) return [];
  const [{ now }]: { now: Date }[] = await context.manager.query(
    "SELECT clock_timestamp() AS now",
  );
  const recent = await recentRuns(context, environmentId);
  const label = await labels(context, environmentId);
  const out: TelemetryBudgetStandingDto[] = [];
  for (const { budget, declared } of limits) {
    const { group, runs } = groupOf(budget);
    const day = dayOf(budget, now);
    const filter: UsageFilter = {
      workspaceId: context.workspaceId,
      environmentId,
      day,
      ...(runs ? { runRefs: recent } : {}),
    };
    const rows =
      runs && !recent.length
        ? []
        : await measuredUsage(context.manager, budget, filter, group);
    const shown = rows
      .filter((row) => group === "none" || row.used > 0)
      .sort((a, b) => b.used - a.used)
      .slice(0, PER_BUDGET);
    const standings = shown.length
      ? shown
      : [{ key: null, used: 0, through: null }];
    for (const row of standings) {
      // The console shows any lever whose share is passed: past it,
      // starting a subagent on its model is denied.
      const judged = stateOf(budget, row.used, () => true);
      out.push({
        id: declared,
        name: budget.name,
        unit: budget.unit,
        used: row.used,
        limit: budget.limit,
        state: judged.state,
        window: {
          per: budget.per,
          across: budget.across,
          endsAt: day?.end.toISOString() ?? null,
        },
        measuredThrough: row.through?.toISOString() ?? null,
        scope: label(group, row.key),
        ...(judged.state === "lever" ? { lever: judged.lever } : {}),
      });
    }
  }
  return out;
}
