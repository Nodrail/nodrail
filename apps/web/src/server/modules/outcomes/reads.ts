import "server-only";
import { z } from "zod";
import {
  type OutcomeBreakdown,
  type OutcomeInsightsDto,
  type OutcomeRange,
  type PrOutcomeDto,
  type PrOutcomeListDto,
} from "@/contracts/v1/outcomes";
import {
  parseRows,
  requireCapability,
  type WorkspaceContext,
} from "@/server/db/context";
import { outcomeStats, survived, type OutcomeStats } from "@/lib/outcomes";
import { addUsd, divideUsd, sumUsd } from "@/lib/usd";
import { effectiveUsage } from "@/server/modules/usage/effective";
import {
  breakdownLabels,
  breakdownOf,
  usageBy,
  visible,
} from "@/server/modules/usage/reads";
import { breakdownKey } from "@/contracts/v1/keys";
import { runRefOf } from "@/server/modules/usage/sessions";
import { outcomeRunKey } from "./ingest";
import { findEnvironment } from "@/server/modules/workspaces";

/**
 * Reading PR outcomes with the measured cost of the run that made each one,
 * always through effectiveUsage(). A PR's cost is its run's usage (by the
 * run key's hash, connected or local alike) up to its merge, and after the
 * previous PR merged from the same branch, so a reused branch name never
 * counts one PR's work twice. A person who doesn't see the whole workspace
 * sees every PR but only their own usage in its cost.
 */

const RANGE_INTERVAL: Record<OutcomeRange, string> = {
  "7d": "7 days",
  "30d": "30 days",
  "90d": "90 days",
};

/** The most PRs a list answers, newest first. */
const MAX_LISTED = 500;
/** The most PRs one insight counts; past it, it says it was cut short. */
const MAX_COUNTED = 5000;

/** The key of PRs no measured usage worked on; no model, id or blank is it. */
export const UNMEASURED_KEY = "(unmeasured)";
const UNMEASURED_LABEL = "No measured usage";

const outcomeRow = z.object({
  id: z.uuid(),
  repository: z.string(),
  pr_number: z.number(),
  head_branch: z.string(),
  keys: z.record(z.string(), z.string()),
  merged_at: z.date(),
  merged_unmodified: z.boolean(),
  reverted: z.boolean(),
  churned_lines: z.number().nullable(),
  lines_added: z.number(),
  run_key: z.string(),
  run_ref: z.string(),
});
type OutcomeRow = z.infer<typeof outcomeRow>;

const COLUMNS = `o.id, o.repository, o.pr_number, o.head_branch, o.keys, o.merged_at,
  o.merged_unmodified, o.reverted, o.churned_lines, o.lines_added, o.run_key,
  o.run_ref`;

const toDto = (row: OutcomeRow, costUsd: string | null): PrOutcomeDto => {
  const facts = {
    reverted: row.reverted,
    churnedLines: row.churned_lines,
    linesAdded: row.lines_added,
  };
  return {
    repository: row.repository,
    prNumber: row.pr_number,
    headBranch: row.head_branch,
    keys: row.keys,
    mergedAt: row.merged_at.toISOString(),
    mergedUnmodified: row.merged_unmodified,
    ...facts,
    costUsd,
    survived: survived(facts),
  };
};

const costRow = z.object({
  id: z.uuid(),
  key: z.string(),
  cost_usd: z.string().nullable(),
});

/**
 * Each outcome's measured cost, grouped by `key` (an expression on `p`, the
 * usage row): outcome id → key → USD, or null for tokens only. An outcome
 * with no usage at all is absent.
 */
async function costsOf(
  context: WorkspaceContext,
  environmentId: string,
  outcomes: OutcomeRow[],
  key: string,
) {
  const costs = new Map<string, Map<string, string | null>>();
  if (outcomes.length === 0) return costs;
  const scope = visible(context, 5);
  const rows = parseRows(
    costRow,
    await context.manager.query(
      `WITH runs AS (
         SELECT o.id, o.run_ref, o.merged_at,
                lag(o.merged_at) OVER (
                  PARTITION BY o.run_ref ORDER BY o.merged_at, o.id) AS after
         FROM nodrail.pr_outcomes o
         WHERE o.workspace_id = $1 AND o.environment_id = $2
           AND o.run_ref = ANY($3::text[])),
       effective AS (${effectiveUsage(
         `p.workspace_id = $1 AND p.environment_id = $2
          AND p.run_ref = ANY($3::text[]) AND ${scope.where}`,
       )})
       SELECT r.id, ${key} AS key, sum(p.cost_usd)::text AS cost_usd
       FROM runs r
       JOIN effective p ON p.run_ref = r.run_ref
        AND p.window_end <= r.merged_at
        AND (r.after IS NULL OR p.window_end > r.after)
       WHERE r.id = ANY($4::uuid[])
       GROUP BY 1, 2`,
      [
        context.workspaceId,
        environmentId,
        [...new Set(outcomes.map((o) => o.run_ref))],
        outcomes.map((o) => o.id),
        ...scope.params,
      ],
    ),
  );
  for (const row of rows) {
    const byKey = costs.get(row.id) ?? new Map<string, string | null>();
    // Written plainly, as every USD figure is ("1", not "1.0000000000").
    byKey.set(row.key, addUsd(row.cost_usd, null));
    costs.set(row.id, byKey);
  }
  return costs;
}

/** The whole cost of each outcome's run: null when nothing measured one. */
async function totalCosts(
  context: WorkspaceContext,
  environmentId: string,
  outcomes: OutcomeRow[],
) {
  const costs = await costsOf(context, environmentId, outcomes, "''");
  return (id: string) => costs.get(id)?.get("") ?? null;
}

/** PRs merged in the window, newest first, at most `limit`. */
async function mergedIn(
  context: WorkspaceContext,
  environmentId: string,
  range: OutcomeRange,
  limit: number,
) {
  return parseRows(
    outcomeRow,
    await context.manager.query(
      `SELECT ${COLUMNS} FROM nodrail.pr_outcomes o
       WHERE o.workspace_id = $1 AND o.environment_id = $2
         AND o.merged_at >= clock_timestamp() - $3::interval
       ORDER BY o.merged_at DESC, o.id
       LIMIT $4`,
      [context.workspaceId, environmentId, RANGE_INTERVAL[range], limit],
    ),
  );
}

/** `GET /outcomes`: merged PRs in the window with their run's cost. */
export async function listOutcomes(
  context: WorkspaceContext,
  environmentSlug: string,
  range: OutcomeRange,
): Promise<PrOutcomeListDto> {
  requireCapability(context, "workspace:read");
  const environment = await findEnvironment(context, environmentSlug);
  const rows = await mergedIn(context, environment.id, range, MAX_LISTED);
  const cost = await totalCosts(context, environment.id, rows);
  return { range, outcomes: rows.map((row) => toDto(row, cost(row.id))) };
}

/**
 * The PRs merged in the window, added up once each with their run's cost
 * and no breakdown, as `GET /insights/outcomes` totals them: the
 * dashboard's cost per surviving PR. At most MAX_COUNTED, the newest.
 */
export async function outcomeTotals(
  context: WorkspaceContext,
  environmentId: string,
  range: OutcomeRange,
) {
  const rows = await mergedIn(context, environmentId, range, MAX_COUNTED);
  const cost = await totalCosts(context, environmentId, rows);
  return outcomeStats(rows.map((row) => toDto(row, cost(row.id))));
}

const runsRow = z.object({
  key: z.string(),
  runs: z.number(),
  merged: z.number(),
});

/**
 * Per `key` (an expression on `p`, the usage row): the runs its measured
 * usage worked on in the window, by their key's hash, and how many of them
 * had a PR merged from their branch in the window. A repository's base
 * branch, as its outcomes name it, is no run that merges a PR: its runs are
 * left out.
 */
async function runsWorked(
  context: WorkspaceContext,
  environmentId: string,
  range: OutcomeRange,
  key: string,
) {
  const bases = parseRows(
    z.object({ repository: z.string(), base_branch: z.string() }),
    await context.manager.query(
      `SELECT DISTINCT o.repository, o.base_branch FROM nodrail.pr_outcomes o
       WHERE o.workspace_id = $1 AND o.environment_id = $2`,
      [context.workspaceId, environmentId],
    ),
  ).map((row) => runRefOf(outcomeRunKey(row.repository, row.base_branch)));
  const scope = visible(context, 5);
  const rows = parseRows(
    runsRow,
    await context.manager.query(
      `WITH effective AS (${effectiveUsage(
        `p.workspace_id = $1 AND p.environment_id = $2
         AND p.window_end >= clock_timestamp() - $3::interval
         AND p.run_ref IS NOT NULL AND NOT (p.run_ref = ANY($4::text[]))
         AND ${scope.where}`,
      )}),
       merged AS (
         SELECT DISTINCT o.run_ref FROM nodrail.pr_outcomes o
         WHERE o.workspace_id = $1 AND o.environment_id = $2
           AND o.merged_at >= clock_timestamp() - $3::interval)
       SELECT ${key} AS key, count(DISTINCT p.run_ref)::int AS runs,
              count(DISTINCT m.run_ref)::int AS merged
       FROM effective p
       LEFT JOIN merged m ON m.run_ref = p.run_ref
       GROUP BY 1`,
      [
        context.workspaceId,
        environmentId,
        RANGE_INTERVAL[range],
        bases,
        ...scope.params,
      ],
    ),
  );
  return new Map(
    rows.map((row) => [
      row.key,
      {
        runs: row.runs,
        mergeRate: row.runs === 0 ? null : row.merged / row.runs,
      },
    ]),
  );
}

const NO_RUNS = { runs: 0, mergeRate: null };

/**
 * Each value's whole measured spend in the window (an issue's, by
 * `key.issue`), every run and session that had it, whether or not a PR
 * merged from it: what the value cost to ship.
 */
async function valueSpend(
  context: WorkspaceContext,
  environmentId: string,
  { range, by }: { range: OutcomeRange; by: OutcomeBreakdown },
) {
  const scope = visible(context, 4);
  const usage = await usageBy(
    context,
    breakdownOf(by).key,
    `p.workspace_id = $1 AND p.environment_id = $2
     AND p.window_end >= clock_timestamp() - $3::interval AND ${scope.where}`,
    [
      context.workspaceId,
      environmentId,
      RANGE_INTERVAL[range],
      ...scope.params,
    ],
  );
  usage.delete("");
  return new Map([...usage].map(([key, each]) => [key, each.costUsd]));
}

/**
 * By a key, the cost per merged and per surviving PR is the value's whole
 * spend over its PRs, not only the spend before each merge: "$ per shipped
 * issue". Other rows keep each PR's own cost.
 */
const perValue = (stats: OutcomeStats, spent: string | null | undefined) =>
  spent === undefined
    ? stats
    : {
        ...stats,
        costPerMergedUsd: divideUsd(spent, stats.merged),
        costPerSurvivingUsd: divideUsd(spent, stats.surviving),
      };

/**
 * `GET /insights/outcomes`: per agent, person, project ("repo" in the
 * console), model or a declared key, the runs its measured usage worked on in the window
 * and the share of them that merged a PR, the PRs merged in the window
 * that its measured usage worked on, how many were merged unmodified,
 * reverted or survived, the churn rate, and cost per merged and per
 * surviving PR; and the same figures for the window as a whole. A PR
 * worked on by two models counts once under each, with each one's cost,
 * and once in the totals; a PR no measured usage worked on counts under
 * "No measured usage".
 */
async function outcomeInsightsByKey(
  context: WorkspaceContext,
  environmentSlug: string,
  range: OutcomeRange,
  {
    by,
    key,
    keyIsLabel = false,
  }: {
    by: OutcomeBreakdown;
    key: string;
    keyIsLabel?: boolean;
  },
): Promise<OutcomeInsightsDto> {
  requireCapability(context, "workspace:read");
  const environment = await findEnvironment(context, environmentSlug);
  const read = await mergedIn(context, environment.id, range, MAX_COUNTED + 1);
  const truncated = read.length > MAX_COUNTED;
  const rows = read.slice(0, MAX_COUNTED);
  const costs = await costsOf(context, environment.id, rows, key);
  const runs = await runsWorked(context, environment.id, range, key);
  const allRuns = await runsWorked(context, environment.id, range, "''");
  const prs = new Map<string, PrOutcomeDto[]>(
    [...runs.keys()].map((key) => [key, []]),
  );
  const all: PrOutcomeDto[] = [];
  for (const row of rows) {
    // By a key, a PR no usage was measured for still counts under its own.
    const name = breakdownKey(by);
    const unmeasured = (name && row.keys[name]) || UNMEASURED_KEY;
    const byKey = costs.get(row.id) ?? new Map([[unmeasured, null]]);
    for (const [key, cost] of byKey)
      prs.set(key, [...(prs.get(key) ?? []), toDto(row, cost)]);
    all.push(
      toDto(row, costs.has(row.id) ? sumUsd([...byKey.values()]) : null),
    );
  }
  const named = [...prs.keys()].filter((each) => each !== UNMEASURED_KEY);
  const label = keyIsLabel
    ? (value: string) => value
    : await breakdownLabels(context, by, named);
  const spent =
    breakdownKey(by) !== null
      ? await valueSpend(context, environment.id, { range, by })
      : null;
  const answer = [...prs].map(([key, each]) => ({
    key,
    label: key === UNMEASURED_KEY ? UNMEASURED_LABEL : label(key),
    ...(runs.get(key) ?? NO_RUNS),
    ...perValue(outcomeStats(each), spent?.get(key)),
  }));
  answer.sort(
    (a, b) =>
      Number(a.key === UNMEASURED_KEY) - Number(b.key === UNMEASURED_KEY) ||
      b.merged - a.merged ||
      b.runs - a.runs ||
      (a.label < b.label ? -1 : 1),
  );
  return {
    by,
    totals: { ...(allRuns.get("") ?? NO_RUNS), ...outcomeStats(all) },
    truncated,
    rows: answer,
  };
}

/** Existing insights keep grouping agents by their Nodrail credential ID. */
export function outcomeInsights(
  context: WorkspaceContext,
  environmentSlug: string,
  range: OutcomeRange,
  by: OutcomeBreakdown,
): Promise<OutcomeInsightsDto> {
  return outcomeInsightsByKey(context, environmentSlug, range, {
    by,
    key: breakdownOf(by).key,
  });
}

/** Scorecards align PR attribution with the agent names on run receipts. */
export function outcomeInsightsByAgentName(
  context: WorkspaceContext,
  environmentSlug: string,
  range: OutcomeRange,
): Promise<OutcomeInsightsDto> {
  return outcomeInsightsByKey(context, environmentSlug, range, {
    by: "agent",
    key: "coalesce(lower(p.agent_name), '')",
    keyIsLabel: true,
  });
}

/**
 * The latest merged PR of each run, by the run key's hash, and when `keys`
 * is given only where the raw key is that too: environment-wide, the
 * hashes find the rows through pr_outcomes_by_run.
 */
async function latestOutcomes(
  context: WorkspaceContext,
  environmentId: string,
  refs: string[],
  keys: string[] | null,
) {
  if (refs.length === 0) return [];
  const rows = parseRows(
    outcomeRow,
    await context.manager.query(
      `SELECT DISTINCT ON (o.run_ref, o.run_key) ${COLUMNS}
       FROM nodrail.pr_outcomes o
       WHERE o.workspace_id = $1 AND o.environment_id = $2
         AND o.run_ref = ANY($3::text[])
         AND ($4::text[] IS NULL OR o.run_key = ANY($4::text[]))
       ORDER BY o.run_ref, o.run_key, o.merged_at DESC, o.id`,
      [context.workspaceId, environmentId, refs, keys],
    ),
  );
  const cost = await totalCosts(context, environmentId, rows);
  return rows.map((row) => ({ row, dto: toDto(row, cost(row.id)) }));
}

/** Connected runs' latest PR outcomes, by their raw run key. */
export async function outcomesByRunKey(
  context: WorkspaceContext,
  environmentId: string,
  keys: string[],
): Promise<Map<string, PrOutcomeDto>> {
  const unique = [...new Set(keys)];
  const found = await latestOutcomes(
    context,
    environmentId,
    unique.map(runRefOf),
    unique,
  );
  return new Map(found.map(({ row, dto }) => [row.run_key, dto]));
}

/** Local runs' latest PR outcomes, by the run key's hash they report. */
export async function outcomesByRunRef(
  context: WorkspaceContext,
  environmentId: string,
  refs: string[],
): Promise<Map<string, PrOutcomeDto>> {
  const found = await latestOutcomes(
    context,
    environmentId,
    [...new Set(refs)],
    null,
  );
  const latest = new Map<string, PrOutcomeDto>();
  // Two repositories can't share a hash; if one ever did, the newest wins.
  for (const { row, dto } of found) {
    const held = latest.get(row.run_ref);
    if (!held || held.mergedAt < dto.mergedAt) latest.set(row.run_ref, dto);
  }
  return latest;
}
