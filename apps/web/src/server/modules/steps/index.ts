import "server-only";
import {
  MAX_QUERY_GROUPS,
  sinceMs,
  sortRows,
  tidy,
  type Measure,
  type PolicyGate,
  type QueryAnswer,
  type QueryRow,
  type StepQuery,
  type StepRecord,
} from "@nodrail/sdk";
import { agentName } from "@nodrail/sdk/hook-runs";
import { seesWholeWorkspace } from "@/contracts/v1/access";
import type { WorkspaceContext } from "@/server/db/context";
import { storedRunPolicy } from "@/server/modules/runs/policy";
import { findEnvironment } from "@/server/modules/workspaces";
import {
  Params,
  STEPS,
  filtersOf,
  groupOf,
  measureColumns,
  measuresOf,
} from "./sql";

// The step query (`GET /runs/steps`, MCP `query_steps` with a token, and the
// console's Insights), aggregated in SQL: at most 90 days of steps, at most
// MAX_QUERY_GROUPS + 1 groups and 100 listed steps come back.

type Row = { g: string | number | boolean | null } & Record<string, unknown>;
type Scope = { params: Params; query: StepQuery; agent: string | null };

const number = (value: unknown) =>
  value === null || value === undefined ? null : Number(value);

/**
 * $1 workspace, $2 environment, $3 the window's start; for steps, $4
 * whether the person sees the whole workspace and $5 who they are, as
 * reported steps are read.
 */
function scopeFor(
  context: WorkspaceContext,
  environmentId: string,
  query: StepQuery,
  reported = true,
): Scope {
  const since = new Date(Date.now() - sinceMs(query.since));
  return {
    params: new Params([
      context.workspaceId,
      environmentId,
      since,
      ...(reported
        ? [seesWholeWorkspace(context.role), context.principal.userId]
        : []),
    ]),
    query,
    agent: query.agent === undefined ? null : agentName(query.agent),
  };
}

/** count, sum, per_merged and first_pass, per group. */
async function stepRows(
  context: WorkspaceContext,
  { params, query, agent }: Scope,
  measures: Measure[],
  gates: readonly PolicyGate[],
) {
  const requirements = gates.flatMap((gate) => gate.requires);
  const group = groupOf(params, query);
  const columns = measureColumns(params, measures, requirements);
  const merged = measures.some((measure) => measure.kind === "per_merged")
    ? `EXISTS (SELECT 1 FROM nodrail.pr_outcomes o
               WHERE o.workspace_id = $1 AND o.environment_id = $2
                 AND o.run_ref = steps.run_ref AND o.merged_at >= $3)`
    : "false";
  const where = filtersOf(params, query, agent);
  const rows: Row[] = await context.manager.query(
    `WITH ${STEPS},
     kept AS (SELECT *, ${merged} AS merged FROM steps WHERE ${where})
     SELECT ${group} AS g${columns.length ? `, ${columns.join(", ")}` : ""}
     FROM kept GROUP BY 1 ORDER BY 1 LIMIT ${MAX_QUERY_GROUPS + 1}`,
    params.values,
  );
  return rows;
}

/**
 * gate_fail_rate, per group: the calls a gate is about (its tool, operation
 * and resource; not its parameter conditions) or held, whoever decided
 * them. Cloud holds a call with `run_hold`; a host that decided names the
 * gate that denied it.
 */
async function gateRows(
  context: WorkspaceContext,
  { params, query, agent }: Scope,
  gates: readonly PolicyGate[],
) {
  const scopes = params.add(
    JSON.stringify(
      gates.map((gate) => ({
        tool: gate.toolKey,
        operation: gate.operationKey,
        kind: gate.resource.kind,
        match: gate.resource.match,
        value: gate.resource.value ?? null,
      })),
    ),
  );
  const gateIds = params.add(gates.map((gate) => gate.id));
  const group = groupOf(params, query);
  const where = filtersOf(params, query, agent);
  const rows: Row[] = await context.manager.query(
    `WITH calls AS (
       SELECT coalesce(s.agent, 'main') AS agent, r.keys,
              CASE WHEN s.id IS NULL THEN jsonb_build_object('agent', 'main')
                   ELSE jsonb_build_object(
                     'agent', s.agent, 'verdict', s.verdict,
                     'usage', coalesce(s.receipt->'usage', '{}'::jsonb)) END AS rec,
              (ar.run_hold->>'kind' = 'gate'
               OR (ar.decided_by = 'host' AND ar.initial_evaluation = 'denied'
                   AND ar.host_rule_id = ANY(${gateIds}::text[]))) AS held,
              EXISTS (
                SELECT 1 FROM jsonb_to_recordset(${scopes}::jsonb)
                  AS g(tool text, operation text, kind text, match text, value text)
                WHERE g.tool = ar.tool_key AND g.operation = ar.operation_key
                  AND g.kind = ar.resource_kind
                  AND (g.match = 'any'
                       OR (g.match = 'exact' AND ar.resource_id = g.value)
                       OR (g.match = 'prefix' AND starts_with(ar.resource_id, g.value)))
              ) AS covered
       FROM nodrail.action_requests ar
       JOIN nodrail.runs r ON r.workspace_id = ar.workspace_id AND r.id = ar.run_id
       LEFT JOIN nodrail.run_steps s
         ON s.workspace_id = ar.workspace_id AND s.run_id = ar.run_id
        AND s.step_key = ar.step_key
       WHERE ar.workspace_id = $1 AND ar.environment_id = $2
         AND ar.created_at >= $3)
     SELECT ${group} AS g, count(*) FILTER (WHERE held)::int AS held,
            count(*)::int AS of
     FROM calls WHERE (covered OR held) AND ${where}
     GROUP BY 1 ORDER BY 1 LIMIT ${MAX_QUERY_GROUPS + 1}`,
    params.values,
  );
  return rows;
}

/** The newest matching steps, with what Cloud keeps of each. */
async function listed(context: WorkspaceContext, scope: Scope, limit: number) {
  const { params, query, agent } = scope;
  const where = filtersOf(params, query, agent);
  const rows: { run_name: string; step: string; at: Date; rec: StepRecord }[] =
    await context.manager.query(
      `WITH ${STEPS}
       SELECT run_name, step, at, rec FROM steps WHERE ${where}
       ORDER BY at DESC, step LIMIT ${params.add(limit)}`,
      params.values,
    );
  return rows.map((row) => ({
    run: row.run_name,
    step: row.step,
    at: row.at.toISOString(),
    record: row.rec,
  }));
}

function valueOf(measure: Measure, index: number, row: Row | undefined) {
  const at = (name: string) => number(row?.[name]);
  const name = `m${index}`;
  switch (measure.kind) {
    case "count":
      return at(name) ?? 0;
    case "sum":
      return tidy(at(name));
    case "first_pass":
      return { count: at(name) ?? 0, of: at(`${name}_of`) ?? 0 };
    case "per_merged":
      return { sum: tidy(at(name)), merged: at(`${name}_of`) ?? 0 };
    case "gate_fail_rate":
      return { held: at("held") ?? 0, of: at("of") ?? 0 };
  }
}

/** Steps' and calls' groups as one answer. */
function joined(measures: Measure[], steps: Row[], calls: Row[] | null) {
  const groups = new Map<string, { step?: Row; call?: Row; group: Row["g"] }>();
  const at = (row: Row) => {
    const id = JSON.stringify(row.g);
    const held = groups.get(id) ?? { group: row.g };
    groups.set(id, held);
    return held;
  };
  for (const row of steps) at(row).step = row;
  for (const row of calls ?? []) at(row).call = row;
  return sortRows([...groups.values()]).map(
    ({ group, step, call }): QueryRow => ({
      group,
      values: Object.fromEntries(
        measures.map((measure, index) => [
          measure.text,
          valueOf(
            measure,
            index,
            measure.kind === "gate_fail_rate" ? call : step,
          ),
        ]),
      ),
    }),
  );
}

/** `GET /runs/steps`: the step query over this environment. */
export async function querySteps(
  context: WorkspaceContext,
  environmentSlug: string,
  query: StepQuery,
): Promise<QueryAnswer> {
  const environment = await findEnvironment(context, environmentSlug);
  const measures = measuresOf(query);
  const gated = measures.some(
    (measure) =>
      measure.kind === "first_pass" || measure.kind === "gate_fail_rate",
  );
  const gates = gated
    ? (await storedRunPolicy(context, environment.id)).gates
    : [];
  const steps = await stepRows(
    context,
    scopeFor(context, environment.id, query),
    measures,
    gates,
  );
  const calls = measures.some((measure) => measure.kind === "gate_fail_rate")
    ? await gateRows(
        context,
        scopeFor(context, environment.id, query, false),
        gates,
      )
    : null;
  const rows = joined(measures, steps, calls);
  return {
    source: "cloud",
    since: query.since,
    group_by: query.group_by ?? null,
    measures: query.measures,
    rows: rows.slice(0, MAX_QUERY_GROUPS),
    truncated:
      rows.length > MAX_QUERY_GROUPS ||
      steps.length > MAX_QUERY_GROUPS ||
      (calls?.length ?? 0) > MAX_QUERY_GROUPS,
    ...(query.list
      ? {
          steps: await listed(
            context,
            scopeFor(context, environment.id, query),
            query.list,
          ),
        }
      : {}),
  };
}
