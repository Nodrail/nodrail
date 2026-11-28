import "server-only";
import { leverMatches, type TelemetryBudget } from "@nodrail/sdk";
import {
  telemetryStandingQuery,
  type TelemetryBudgetStandingDto,
  type TelemetryStandingDto,
} from "@/contracts/v1/telemetry-budgets";
import { parseInput, type RuntimeContext } from "@/server/db/context";
import { liveRunPolicy } from "@/server/modules/runs/history";
import {
  liveRevision,
  requirePolicyOwnership,
} from "@/server/modules/runtime/policy-revision";
import {
  installationPerson,
  noteSessionRef,
} from "@/server/modules/usage/sessions";
import {
  dayOf,
  measuredUsage,
  stateOf,
  telemetryLimits,
  type UsageFilter,
} from "./telemetry-usage";

// Where the live version's telemetry budgets stand for a host's run, as
// `GET /api/v1/runtime/budgets/standing` answers it before a session, a
// subagent or a call starts. Computed from the measured usage on each call
// (no reservations), with each budget's window row locked FOR SHARE while
// it is read, so the window can't be retired under the answer.

/**
 * Who is asking: this installation's run, by its key's hash (the raw key is
 * never sent here), and the person it acts for.
 */
type Asker = {
  context: RuntimeContext;
  runRef: string | null;
  /** The connected run of this installation with that key, if any. */
  runId: string | null;
  person: string | null;
  now: Date;
};

type WindowRow = {
  key: string;
  runId: string | null;
  userId: string | null;
  day: { key: string; start: Date; end: Date } | null;
};

type Day = ReturnType<typeof dayOf>;

/**
 * The window row a budget keeps for the asker, or null where none can be
 * kept: a run's without a connected run, a person's without a person, or a
 * run window when the call has no run.
 */
function windowRow(
  budget: TelemetryBudget,
  { runRef, runId, person }: Asker,
  day: Day,
): WindowRow | null {
  const base = { runId: null, userId: null, day };
  const dayKey = day ? `:day:${day.key}` : "";
  const perRun = budget.per === "run";
  if (perRun && !runRef) return null;
  if (budget.across === "run")
    return runId ? { ...base, key: `run:${runId}${dayKey}`, runId } : null;
  if (budget.across === "person")
    return person
      ? {
          ...base,
          key: perRun
            ? `run-ref:${runRef}:person:${person}`
            : `person:${person}${dayKey}`,
          userId: person,
        }
      : null;
  return perRun
    ? { ...base, key: `run-ref:${runRef}` }
    : { ...base, key: `day${dayKey}` };
}

/**
 * The window a budget counts the asker's usage in, and the usage filter
 * that reads it: this installation's own run (`across: run`, as runs read
 * it), the person it acts for (a machine acting for nobody counts as
 * itself), or the environment; per run, that run only.
 */
function windowOf(budget: TelemetryBudget, asker: Asker) {
  const { context, runRef, person, now } = asker;
  const day = dayOf(budget, now);
  const byPerson = budget.across === "person" && person !== null;
  const byMachine =
    budget.across === "run" || (budget.across === "person" && !person);
  const filter: UsageFilter = {
    workspaceId: context.workspaceId,
    environmentId: context.environmentId,
    day,
    runRef: budget.per === "run" || budget.across === "run" ? runRef : null,
    installationId: byMachine ? context.installationId : null,
    userId: byPerson ? person : null,
  };
  // A run's budget with no run counts nothing.
  const counts =
    runRef !== null || (budget.per === "day" && budget.across !== "run");
  return { filter, row: windowRow(budget, asker, day), counts };
}

/** Creates the window row if new and holds it FOR SHARE until the answer is sent. */
async function shareWindow(
  { context }: Asker,
  budget: TelemetryBudget,
  row: WindowRow,
) {
  const { manager, workspaceId, environmentId } = context;
  await manager.query(
    `INSERT INTO nodrail.budget_windows
       (workspace_id, environment_id, budget_key, window_key, per, across,
        run_id, run_key, user_id, step_key, day, timezone, starts_at, ends_at, unit)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, NULL, $9, $10, $11, $12, $13)
     ON CONFLICT (workspace_id, environment_id, budget_key, window_key)
     DO NOTHING`,
    [
      workspaceId,
      environmentId,
      budget.id,
      row.key,
      budget.per,
      budget.across,
      row.runId,
      row.userId,
      row.day?.key ?? null,
      row.day ? budget.timezone : null,
      row.day?.start ?? null,
      row.day?.end ?? null,
      budget.unit,
    ],
  );
  await manager.query(
    `SELECT id FROM nodrail.budget_windows
     WHERE workspace_id = $1 AND environment_id = $2
       AND budget_key = $3 AND window_key = $4
     FOR SHARE`,
    [workspaceId, environmentId, budget.id, row.key],
  );
}

async function standingOf(
  asker: Asker,
  { budget, declared }: { budget: TelemetryBudget; declared: string },
  model: string | null,
): Promise<TelemetryBudgetStandingDto> {
  const { filter, row, counts } = windowOf(budget, asker);
  if (row) await shareWindow(asker, budget, row);
  const [total] = counts
    ? await measuredUsage(asker.context.manager, budget, filter)
    : [];
  const used = total?.used ?? 0;
  const judged = stateOf(
    budget,
    used,
    (lever) => model !== null && leverMatches(lever.model, model),
  );
  return {
    id: declared,
    name: budget.name,
    unit: budget.unit,
    used,
    limit: budget.limit,
    state: judged.state,
    window: {
      per: budget.per,
      across: budget.across,
      endsAt: filter.day?.end.toISOString() ?? null,
    },
    measuredThrough: total?.through?.toISOString() ?? null,
    ...(judged.state === "lever" ? { lever: judged.lever } : {}),
  };
}

/** This installation's connected run whose key hashes to `runRef`, if any. */
async function connectedRun(context: RuntimeContext, runRef: string | null) {
  if (!runRef) return null;
  const [found]: { id: string }[] = await context.manager.query(
    `SELECT id FROM nodrail.runs
     WHERE workspace_id = $1 AND environment_id = $2 AND installation_id = $3
       AND key_ref = $4
     ORDER BY created_at DESC
     LIMIT 1`,
    [
      context.workspaceId,
      context.environmentId,
      context.installationId,
      runRef,
    ],
  );
  return found?.id ?? null;
}

/**
 * Where each telemetry budget of the live version stands for this host's
 * run: used up (`exhausted`), past a lever for the declared `model`
 * (`lever`), or `ok`. The run and session are also noted, so the session's
 * measured usage joins the run, as the access check does.
 */
export async function telemetryStanding(
  context: RuntimeContext,
  rawQuery: unknown,
): Promise<TelemetryStandingDto> {
  const query = parseInput(telemetryStandingQuery, rawQuery);
  await requirePolicyOwnership(context);
  const runRef = query.run_ref ?? null;
  const runId = await connectedRun(context, runRef);
  const person = await installationPerson(context);
  if (runRef && query.session)
    await noteSessionRef(
      {
        manager: context.manager,
        workspaceId: context.workspaceId,
        environmentId: context.environmentId,
        installationId: context.installationId,
        userId: person,
        projectId: context.enrollmentProjectId ?? null,
        runId,
      },
      { runRef, session: query.session },
    );
  const limits = telemetryLimits(
    liveRunPolicy((await liveRevision(context))?.run_policy),
  );
  if (!limits.length) return { budgets: [] };
  const [{ now }]: { now: Date }[] = await context.manager.query(
    "SELECT clock_timestamp() AS now",
  );
  const asker: Asker = { context, runRef, runId, person, now };
  // Windows are held in one order, budget by budget, as permits hold theirs.
  const ordered = [...limits].sort((a, b) =>
    a.budget.id < b.budget.id ? -1 : a.budget.id > b.budget.id ? 1 : 0,
  );
  const budgets: TelemetryBudgetStandingDto[] = [];
  for (const limit of ordered)
    budgets.push(await standingOf(asker, limit, query.model ?? null));
  return { budgets };
}
