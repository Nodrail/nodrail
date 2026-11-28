import "server-only";
import { modelMatches, type TelemetryBudget } from "@nodrail/sdk";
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
  noteSession,
  runRefOf,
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

/** Who is asking: this installation's run, and the person it acts for. */
type Asker = {
  context: RuntimeContext;
  run: string | null;
  runRef: string | null;
  /** The connected run of this installation with that key, if any. */
  runId: string | null;
  person: string | null;
  now: Date;
};

type WindowRow = {
  key: string;
  runId: string | null;
  runKey: string | null;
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
  { run, runId, person }: Asker,
  day: Day,
): WindowRow | null {
  const base = { runId: null, runKey: null, userId: null, day };
  const dayKey = day ? `:day:${day.key}` : "";
  const perRun = budget.per === "run";
  if (perRun && !run) return null;
  if (budget.across === "run")
    return runId
      ? { ...base, key: `run:${runId}${dayKey}`, runId, runKey: run }
      : null;
  if (budget.across === "person")
    return person
      ? {
          ...base,
          key: perRun
            ? `run-key:${run}:person:${person}`
            : `person:${person}${dayKey}`,
          runKey: perRun ? run : null,
          userId: person,
        }
      : null;
  return perRun
    ? { ...base, key: `run-key:${run}`, runKey: run }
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
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, $10, $11, $12, $13, $14)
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
      row.runKey,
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
  const judged = stateOf(budget, used, model, modelMatches);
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

async function connectedRun(context: RuntimeContext, run: string | null) {
  if (!run) return null;
  const [found]: { id: string }[] = await context.manager.query(
    `SELECT id FROM nodrail.runs
     WHERE workspace_id = $1 AND environment_id = $2 AND installation_id = $3
       AND key = $4`,
    [context.workspaceId, context.environmentId, context.installationId, run],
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
  const run = query.run ?? null;
  if (run && query.session)
    await noteSession(context, { run, session: query.session });
  const limits = telemetryLimits(
    liveRunPolicy((await liveRevision(context))?.run_policy),
  );
  if (!limits.length) return { budgets: [] };
  const [{ now }]: { now: Date }[] = await context.manager.query(
    "SELECT clock_timestamp() AS now",
  );
  const asker: Asker = {
    context,
    run,
    runRef: run ? runRefOf(run) : null,
    runId: await connectedRun(context, run),
    person: await installationPerson(context),
    now,
  };
  // Windows are held in one order, budget by budget, as permits hold theirs.
  const ordered = [...limits].sort((a, b) =>
    a.budget.id < b.budget.id ? -1 : a.budget.id > b.budget.id ? 1 : 0,
  );
  const budgets: TelemetryBudgetStandingDto[] = [];
  for (const limit of ordered)
    budgets.push(await standingOf(asker, limit, query.model ?? null));
  return { budgets };
}
