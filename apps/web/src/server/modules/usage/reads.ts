import "server-only";
import { z } from "zod";
import { seesWholeWorkspace } from "@/contracts/v1/access";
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
import { effectiveUsage } from "./effective";

/**
 * Reading measured usage, always through effectiveUsage(): a run's, a
 * local run's, and the environment's spend by model, person, project or
 * agent. USD is added as decimals, never as floating point.
 */

const SCALE = 10n ** 10n;

/** A non-negative decimal as units of 1e-10, numeric(20,10)'s scale. */
function units(value: string): bigint {
  const [whole = "0", fraction = ""] = value.split(".");
  return BigInt(whole) * SCALE + BigInt(fraction.padEnd(10, "0").slice(0, 10));
}

function decimal(value: bigint): string {
  const fraction = (value % SCALE).toString().padStart(10, "0");
  const trimmed = fraction.replace(/0+$/, "");
  return trimmed ? `${value / SCALE}.${trimmed}` : `${value / SCALE}`;
}

/** The sum, written plainly ("0.05", not "0.0500000000"). */
const add = (a: string | null, b: string | null) =>
  a === null && b === null ? null : decimal(units(a ?? "0") + units(b ?? "0"));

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
  through: z.date(),
});

export const emptyUsage = (): RunUsageDto => ({
  source: "telemetry",
  costUsd: null,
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
      model = { model: row.model, costUsd: null, tokens: noTokens() };
      usage.byModel.push(model);
    }
    usage.costUsd = add(usage.costUsd, row.cost_usd);
    model.costUsd = add(model.costUsd, row.cost_usd);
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
async function usageBy(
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
                max(p.window_end) AS through
         FROM effective p
         GROUP BY 1, 2, 3, 4`,
        params,
      ),
    ),
  );
}

/** Whose usage the person may read: everyone's, or their own. */
const visible = (context: WorkspaceContext, at: number) => ({
  where: `($${at} OR p.user_id = $${at + 1})`,
  params: [seesWholeWorkspace(context.role), context.principal.userId],
});

/** Connected runs' usage, by their key hash, in one environment. */
export async function usageByRunRef(
  context: WorkspaceContext,
  environmentId: string,
  refs: string[],
): Promise<Map<string, RunUsageDto>> {
  if (refs.length === 0) return new Map();
  return usageBy(
    context,
    "p.run_ref",
    "p.workspace_id = $1 AND p.environment_id = $2 AND p.run_ref = ANY($3::text[])",
    [context.workspaceId, environmentId, refs],
  );
}

/** Local runs' usage, by `<person>/<run hash>`: each person's own sessions. */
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
     AND concat(p.user_id, '/', p.run_ref) = ANY($3::text[])`,
    [
      context.workspaceId,
      environmentId,
      runs.map(({ userId, run }) => `${userId}/${run}`),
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
  const [run]: { key_ref: string }[] = await context.manager.query(
    `SELECT key_ref FROM nodrail.runs
     WHERE workspace_id = $1 AND environment_id = $2 AND id = $3`,
    [context.workspaceId, environment.id, runId],
  );
  if (!run) throw new AppError("NOT_FOUND");
  const usage = await usageByRunRef(context, environment.id, [run.key_ref]);
  return usage.get(run.key_ref) ?? emptyUsage();
}

const RANGE_INTERVAL: Record<SpendRange, string> = {
  "24h": "24 hours",
  "7d": "7 days",
  "30d": "30 days",
};

/** Each breakdown's key on `p`, and how its rows are named. */
const BREAKDOWN: Record<SpendBreakdown, { key: string; label: string | null }> =
  {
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

const UNNAMED: Record<SpendBreakdown, string> = {
  model: "Unknown model",
  person: "No person",
  project: "No project",
  agent: "No Nodrail agent",
};

/**
 * Measured spend in an environment over the last 24 hours, 7 or 30 days,
 * by model, person, project ("repo" in the console: the enrolled project)
 * or Nodrail agent; the most expensive first. A person who doesn't see the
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
    BREAKDOWN[by].key,
    `p.workspace_id = $1 AND p.environment_id = $2
     AND p.window_end >= clock_timestamp() - $3::interval AND ${scope.where}`,
    [
      context.workspaceId,
      environment.id,
      RANGE_INTERVAL[range],
      ...scope.params,
    ],
  );
  const keys = [...grouped.keys()].filter(Boolean);
  const names = new Map<string, string>();
  const named = BREAKDOWN[by].label;
  if (named && keys.length > 0)
    for (const row of (await context.manager.query(named, [
      context.workspaceId,
      keys,
    ])) as { key: string; label: string }[])
      names.set(row.key, row.label);
  const rows = [...grouped].map(([key, usage]) => ({
    key,
    label:
      key === ""
        ? UNNAMED[by]
        : by === "model"
          ? key
          : (names.get(key) ?? fallbackLabel(by, key)),
    costUsd: usage.costUsd,
    tokens: usage.tokens,
  }));
  rows.sort(
    (a, b) =>
      Number(units(b.costUsd ?? "0") - units(a.costUsd ?? "0")) ||
      total(b.tokens) - total(a.tokens) ||
      (a.label < b.label ? -1 : 1),
  );
  return { range, by, rows };
}

/** A project no report named yet is shown by its id; anything else as unnamed. */
const fallbackLabel = (by: SpendBreakdown, key: string) =>
  by === "project" ? `Project ${key.slice(0, 8)}` : UNNAMED[by];

const total = (tokens: TokenCountsDto) =>
  tokens.input + tokens.output + tokens.cacheRead + tokens.cacheCreation;
