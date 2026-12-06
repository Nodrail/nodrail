import "server-only";
import { z } from "zod";
import { KEY_NAME } from "@nodrail/sdk";
import { seesWholeWorkspace } from "@/contracts/v1/access";
import { breakdownKey, type KeyBreakdown } from "@/contracts/v1/keys";
import {
  AGENT_SCOPES,
  TOKEN_TYPES,
  type RunUsageDto,
  type SpendBreakdown,
  type SpendBreakdownDto,
  type SpendRange,
  type TokenCountsDto,
} from "@/contracts/v1/usage";
import {
  AppError,
  parseRows,
  requireCapability,
  type WorkspaceContext,
} from "@/server/db/context";
import { findEnvironment } from "@/server/modules/workspaces";
import { addUsd, usdUnits } from "@/lib/usd";
import { effectiveUsage } from "./effective";

/**
 * Reading measured usage, always through effectiveUsage(): a run's, a
 * local run's, and the environment's spend by model, person, project or
 * agent, each with the part of its cost that was estimated (prices.ts).
 * USD is added as decimals, never as floating point.
 */

export const noTokens = (): TokenCountsDto => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreation: 0,
});

const usageRow = z.object({
  key: z.string(),
  model: z.string().nullable(),
  agent_scope: z.enum(AGENT_SCOPES).nullable(),
  token_type: z.enum(TOKEN_TYPES).nullable(),
  tokens: z.string().nullable(),
  cost_usd: z.string().nullable(),
  estimated_usd: z.string().nullable(),
  unpriced: z.string().nullable(),
  through: z.date(),
});

export const emptyUsage = (): RunUsageDto => ({
  source: "telemetry",
  costUsd: null,
  estimatedCostUsd: null,
  unpricedTokens: 0,
  tokens: noTokens(),
  byModel: [],
  byScope: { main: noTokens(), subagent: noTokens(), auxiliary: noTokens() },
  measuredThrough: null,
});

/** Each group's usage from its sums by model, scope and token type. */
function summarize(rows: z.infer<typeof usageRow>[]) {
  const out = new Map<string, RunUsageDto>();
  for (const row of rows) {
    const usage = out.get(row.key) ?? emptyUsage();
    out.set(row.key, usage);
    let model = usage.byModel.find((each) => each.model === row.model);
    if (!model) {
      model = {
        model: row.model,
        costUsd: null,
        estimatedCostUsd: null,
        unpricedTokens: 0,
        tokens: noTokens(),
      };
      usage.byModel.push(model);
    }
    for (const each of [usage, model]) {
      each.costUsd = addUsd(each.costUsd, row.cost_usd);
      each.estimatedCostUsd = addUsd(each.estimatedCostUsd, row.estimated_usd);
      each.unpricedTokens += Number(row.unpriced ?? 0);
    }
    if (row.token_type && row.tokens !== null) {
      const tokens = Number(row.tokens);
      usage.tokens[row.token_type] += tokens;
      model.tokens[row.token_type] += tokens;
      usage.byScope[row.agent_scope ?? "main"][row.token_type] += tokens;
    }
    const through = row.through.toISOString();
    if (!usage.measuredThrough || through > usage.measuredThrough)
      usage.measuredThrough = through;
  }
  for (const usage of out.values())
    usage.byModel.sort((a, b) =>
      (a.model ?? "￿") < (b.model ?? "￿") ? -1 : 1,
    );
  return out;
}

/** Usage grouped by `key`, an expression on `p`, over the rows `where` keeps. */
export async function usageBy(
  context: WorkspaceContext,
  key: string,
  where: string,
  params: unknown[],
) {
  return summarize(
    parseRows(
      usageRow,
      await context.manager.query(
        `WITH effective AS (${effectiveUsage(where)})
         SELECT ${key} AS key, p.model, p.agent_scope, p.token_type,
                sum(p.tokens)::text AS tokens, sum(p.cost_usd)::text AS cost_usd,
                sum(p.cost_usd) FILTER (WHERE p.cost_source = 'estimated')::text
                  AS estimated_usd,
                sum(p.tokens) FILTER (
                  WHERE p.cost_source IN ('unpriced', 'unpriced_historic')
                )::text
                  AS unpriced,
                max(p.window_end) AS through
         FROM effective p
         GROUP BY 1, 2, 3, 4`,
        params,
      ),
    ),
  );
}

/** Whose usage the person may read: everyone's, or their own. */
/**
 * Each key filter on the usage's run (`AND ... = $n`), as a breakdown by
 * that key reads it, its value the parameter numbered from `first` on.
 */
export const usageKeyFilters = (
  keys: Record<string, string> | undefined,
  first: number,
) =>
  Object.keys(keys ?? {})
    .map(
      (name, index) =>
        `AND ${breakdownOf(`key.${name}`).key} = $${first + index}`,
    )
    .join(" ");

export const visible = (context: WorkspaceContext, at: number) => ({
  where: `($${at} OR p.user_id = $${at + 1})`,
  params: [seesWholeWorkspace(context.role), context.principal.userId],
});

/** A connected run as its usage is found: its installation and key hash. */
export type ConnectedRun = { installationId: string; keyRef: string };

/** How a connected run's usage is keyed in usageByRun's answer. */
export const connectedRunKey = (run: ConnectedRun) =>
  `${run.installationId}/${run.keyRef}`;

/**
 * Connected runs' usage, in one environment. A run is its installation's:
 * two machines on the same branch have the same key, and so the same key
 * hash, but each run counts only the sessions its own installation's
 * credential sent. The hashes alone pick the rows through
 * usage_points_by_run; the pairs then keep each run's own.
 */
export async function usageByRun(
  context: WorkspaceContext,
  environmentId: string,
  runs: ConnectedRun[],
): Promise<Map<string, RunUsageDto>> {
  if (runs.length === 0) return new Map();
  return usageBy(
    context,
    "concat(p.installation_id, '/', p.run_ref)",
    `p.workspace_id = $1 AND p.environment_id = $2
     AND p.run_ref = ANY($4::text[])
     AND (p.installation_id, p.run_ref) IN (
       SELECT * FROM unnest($3::uuid[], $4::text[]))`,
    [
      context.workspaceId,
      environmentId,
      runs.map((run) => run.installationId),
      runs.map((run) => run.keyRef),
    ],
  );
}

/** How a local run's usage is keyed in usageByPersonRun's answer. */
export const personRunKey = (run: { userId: string; run: string }) =>
  `${run.userId}/${run.run}`;

/**
 * Local runs' usage: each person's own sessions in their run. The run
 * hashes pick the rows through usage_points_by_run; the pairs keep each
 * person's own.
 */
export async function usageByPersonRun(
  context: WorkspaceContext,
  environmentId: string,
  runs: { userId: string; run: string }[],
): Promise<Map<string, RunUsageDto>> {
  if (runs.length === 0) return new Map();
  return usageBy(
    context,
    "concat(p.user_id, '/', p.run_ref)",
    `p.workspace_id = $1 AND p.environment_id = $2
     AND p.run_ref = ANY($4::text[])
     AND (p.user_id, p.run_ref) IN (
       SELECT * FROM unnest($3::uuid[], $4::text[]))`,
    [
      context.workspaceId,
      environmentId,
      runs.map((run) => run.userId),
      runs.map((run) => run.run),
    ],
  );
}

/** `GET /runs/{id}/usage`: the run's measured usage, zero when none yet. */
export async function getRunUsage(
  context: WorkspaceContext,
  environmentSlug: string,
  runId: string,
): Promise<RunUsageDto> {
  if (!z.uuid().safeParse(runId).success) throw new AppError("NOT_FOUND");
  const environment = await findEnvironment(context, environmentSlug);
  const [row]: { installation_id: string; key_ref: string }[] =
    await context.manager.query(
      `SELECT installation_id, key_ref FROM nodrail.runs
       WHERE workspace_id = $1 AND environment_id = $2 AND id = $3`,
      [context.workspaceId, environment.id, runId],
    );
  if (!row) throw new AppError("NOT_FOUND");
  const run = { installationId: row.installation_id, keyRef: row.key_ref };
  const usage = await usageByRun(context, environment.id, [run]);
  return usage.get(connectedRunKey(run)) ?? emptyUsage();
}

const RANGE_INTERVAL: Record<SpendRange, string> = {
  "24h": "24 hours",
  "7d": "7 days",
  "30d": "30 days",
  "90d": "90 days",
};

type BuiltIn = Exclude<SpendBreakdown, KeyBreakdown>;

/** Each built-in breakdown's key on `p`, and how its rows are named. */
const BUILT_IN: Record<BuiltIn, { key: string; label: string | null }> = {
  model: { key: "coalesce(p.model, '')", label: null },
  person: {
    key: "coalesce(p.user_id::text, '')",
    label: `SELECT u.id::text AS key, u.display_name AS label
      FROM nodrail.workspace_memberships m
      JOIN nodrail.users u ON u.id = m.user_id
      WHERE m.workspace_id = $1 AND m.user_id::text = ANY($2::text[])`,
  },
  project: {
    key: "coalesce(p.project_id::text, '')",
    label: `SELECT DISTINCT ON (e.project_id) e.project_id::text AS key, e.project AS label
      FROM nodrail.reported_events e
      WHERE e.workspace_id = $1 AND e.project_id::text = ANY($2::text[])
      ORDER BY e.project_id, e.occurred_at DESC`,
  },
  agent: {
    key: "coalesce(p.agent_id::text, '')",
    label: `SELECT a.id::text AS key, a.external_key AS label
      FROM nodrail.agents a
      WHERE a.workspace_id = $1 AND a.id::text = ANY($2::text[])`,
  },
};

/**
 * A declared key's value for the usage's run: as its session said (the
 * hook's pinned value, connected or local), else as the PR merged from its
 * run's branch gives it, so a run whose hook didn't share it still counts.
 * The name is a checked key name (`^[a-z][a-z0-9_]{0,31}$`), so it is
 * written into the expression as a literal.
 */
const keyExpression = (name: string) => `coalesce(
      (SELECT s.keys->>'${name}' FROM nodrail.run_sessions s
       WHERE s.workspace_id = p.workspace_id
         AND s.environment_id = p.environment_id
         AND s.session_ref = p.session_ref AND s.run_ref = p.run_ref
         AND s.keys->>'${name}' IS NOT NULL
       ORDER BY s.last_seen_at DESC LIMIT 1),
      (SELECT o.keys->>'${name}' FROM nodrail.pr_outcomes o
       WHERE o.workspace_id = p.workspace_id
         AND o.environment_id = p.environment_id
         AND o.run_ref = p.run_ref AND o.keys->>'${name}' IS NOT NULL
       ORDER BY o.merged_at DESC LIMIT 1),
      '')`;

/** A breakdown's key on `p`, and how its rows are named. */
export function breakdownOf(by: SpendBreakdown): {
  key: string;
  label: string | null;
} {
  const name = breakdownKey(by);
  if (name === null) return BUILT_IN[by as BuiltIn];
  if (!KEY_NAME.test(name)) throw new AppError("INVALID_INPUT");
  return { key: keyExpression(name), label: null };
}

const UNNAMED: Record<BuiltIn, string> = {
  model: "Unknown model",
  person: "No person",
  project: "No project",
  agent: "No Nodrail agent",
};

/** What a row with no value is called: "No issue" for `key.issue`. */
const unnamed = (by: SpendBreakdown) =>
  UNNAMED[by as BuiltIn] ?? `No ${breakdownKey(by)}`;

/**
 * Measured spend in an environment over the last 24 hours, 7, 30 or 90 days,
 * by model, person, project ("repo" in the console: the enrolled project),
 * Nodrail agent or a declared key; the most expensive first. A person who doesn't see the
 * whole workspace sees only their own.
 */
export async function spendBreakdown(
  context: WorkspaceContext,
  environmentSlug: string,
  range: SpendRange,
  by: SpendBreakdown,
): Promise<SpendBreakdownDto> {
  requireCapability(context, "workspace:read");
  const environment = await findEnvironment(context, environmentSlug);
  const scope = visible(context, 4);
  const grouped = await usageBy(
    context,
    breakdownOf(by).key,
    `p.workspace_id = $1 AND p.environment_id = $2
     AND p.window_end >= clock_timestamp() - $3::interval AND ${scope.where}`,
    [
      context.workspaceId,
      environment.id,
      RANGE_INTERVAL[range],
      ...scope.params,
    ],
  );
  const label = await breakdownLabels(context, by, [...grouped.keys()]);
  const rows = [...grouped].map(([key, usage]) => ({
    key,
    label: label(key),
    costUsd: usage.costUsd,
    estimatedCostUsd: usage.estimatedCostUsd,
    unpricedTokens: usage.unpricedTokens,
    tokens: usage.tokens,
  }));
  rows.sort(
    (a, b) =>
      Number(usdUnits(b.costUsd ?? "0") - usdUnits(a.costUsd ?? "0")) ||
      total(b.tokens) - total(a.tokens) ||
      (a.label < b.label ? -1 : 1),
  );
  return { range, by, rows };
}

/**
 * How a breakdown's keys read: a model or a key's value as itself, a
 * person, project or agent by name, and the empty key as what it lacks.
 */
export async function breakdownLabels(
  context: WorkspaceContext,
  by: SpendBreakdown,
  keys: string[],
): Promise<(key: string) => string> {
  const named = breakdownOf(by).label;
  const known = keys.filter(Boolean);
  const names = new Map<string, string>();
  if (named && known.length > 0)
    for (const row of (await context.manager.query(named, [
      context.workspaceId,
      known,
    ])) as { key: string; label: string }[])
      names.set(row.key, row.label);
  return (key) =>
    key === ""
      ? unnamed(by)
      : by === "model" || breakdownKey(by) !== null
        ? key
        : (names.get(key) ?? fallbackLabel(by, key));
}

/** A project no report named yet is shown by its id; anything else as unnamed. */
const fallbackLabel = (by: SpendBreakdown, key: string) =>
  by === "project" ? `Project ${key.slice(0, 8)}` : unnamed(by);

const total = (tokens: TokenCountsDto) =>
  tokens.input + tokens.output + tokens.cacheRead + tokens.cacheCreation;
