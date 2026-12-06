import "server-only";
import { MAIN_AGENT, type PolicyGate, type Requirement } from "@nodrail/sdk";
import { z } from "zod";
import type { ReportDto, ReportWindow } from "@/contracts/v1/reports";
import { parseRows, type WorkspaceContext } from "@/server/db/context";
import {
  actionColumns,
  descriptorOf,
} from "@/server/modules/authorizations/action-columns";
import { storedRunPolicy } from "@/server/modules/runs/policy";
import { windowStart } from "@/server/modules/insights/window";
import { findEnvironment } from "@/server/modules/workspaces";
import { computeReport, type ReportAction } from "./compute";

/** Runs active in the window; the database shows only what this person may see. */
const inWindow = `
  SELECT id FROM nodrail.runs
  WHERE workspace_id = $1 AND environment_id = $2
    AND last_activity_at >= ${windowStart}`;

const runRow = z.object({
  id: z.uuid(),
  key: z.string(),
  keys: z.record(z.string(), z.string()),
});

const stepRow = z.object({
  id: z.uuid(),
  run_id: z.uuid(),
  step_key: z.string(),
  agent: z.string(),
  agent_id: z.string(),
  attributes: z.record(z.string(), z.unknown()),
  started_at: z.date().nullable(),
  finished_at: z.date().nullable(),
  verdict: z.string().nullable(),
  usd: z.number().nullable(),
  tokens: z.number().nullable(),
});

/** A receipt's usage figure, when it is a number. */
const usage = (metric: "usd" | "tokens") => `
  CASE WHEN jsonb_typeof(s.receipt->'usage'->'${metric}') = 'number'
       THEN (s.receipt->'usage'->>'${metric}')::float8 END AS ${metric}`;

const actionRow = z.object({
  id: z.uuid(),
  run_id: z.uuid(),
  step_key: z.string().nullable(),
  decided_by: z.enum(["server", "host"]),
  created_at: z.date(),
  agent: z.string().nullable(),
  agent_id: z.uuid(),
  installation_id: z.uuid(),
  ...actionColumns,
  run_hold: z
    .object({
      kind: z.enum(["gate", "budget"]),
      id: z.string(),
      missing: z.array(z.custom<Requirement>()).optional(),
    })
    .nullable(),
});

const toAction = (row: z.infer<typeof actionRow>): ReportAction => ({
  id: row.id,
  runId: row.run_id,
  stepKey: row.step_key,
  decidedBy: row.decided_by,
  at: row.created_at,
  agent: row.agent ?? MAIN_AGENT,
  descriptor: descriptorOf(row),
  hold: row.run_hold
    ? {
        kind: row.run_hold.kind,
        id: row.run_hold.id,
        missing: row.run_hold.missing ?? [],
      }
    : null,
});

/**
 * The parameters gates read when they match: their conditions' fields and a
 * compound command's parts. Nothing else of what an agent sent is loaded.
 */
const paramKeys = (gates: PolicyGate[]) => [
  ...new Set([
    "parts",
    ...gates.flatMap((gate) =>
      gate.conditions.map(({ field }) => field.split(".")[0] ?? field),
    ),
  ]),
];

const latestReceiptProjection = `LEFT JOIN LATERAL (
  SELECT CASE
    WHEN ce.capture = 'captured' AND ce.validation = 'valid'
      AND ce.projection_validation = 'valid'
    THEN ce.payload ELSE '{}'::jsonb END AS attributes
  FROM nodrail.contract_events ce
  JOIN nodrail.runs r
    ON r.workspace_id = ce.workspace_id AND r.id = ce.run_id
  WHERE ce.workspace_id = s.workspace_id AND ce.environment_id = r.environment_id
    AND ce.run_id = s.run_id AND ce.step = s.step_key
    AND ce.surface = 'receipt' AND ce.authority = 'authoritative'
  ORDER BY ce.received_at DESC, ce.id DESC
  LIMIT 1
) receipt ON true`;

export async function loadRows(
  context: WorkspaceContext,
  args: unknown[],
  gates: PolicyGate[],
  includeAttributes = false,
) {
  const query = (sql: string, extra: unknown[] = []) =>
    context.manager.query(sql, [...args, ...extra]);
  const runs = parseRows(
    runRow,
    await query(
      `SELECT id, key, keys FROM nodrail.runs
       WHERE workspace_id = $1 AND id IN (${inWindow})
       ORDER BY last_activity_at DESC, id`,
    ),
  );
  const steps = parseRows(
    stepRow,
    await query(
      `SELECT s.id, s.run_id, s.step_key, s.agent,
              CASE WHEN i.enrollment_project_id IS NOT NULL
                   THEN concat_ws(':', 'project', i.enrollment_project_id::text, lower(s.agent))
                   ELSE concat_ws(':', 'installation', i.agent_id::text, lower(s.agent))
              END AS agent_id,
              ${includeAttributes ? "coalesce(receipt.attributes, '{}')" : "'{}'::jsonb"} AS attributes,
              s.started_at, s.finished_at, s.verdict,
              ${usage("usd")}, ${usage("tokens")}
       FROM nodrail.run_steps s
       JOIN nodrail.installations i
         ON i.workspace_id = s.workspace_id AND i.id = s.installation_id
       ${includeAttributes ? latestReceiptProjection : ""}
       WHERE s.workspace_id = $1 AND s.run_id IN (${inWindow})
       ORDER BY coalesce(s.started_at, s.finished_at), s.id`,
    ),
  );
  const actions = parseRows(
    actionRow,
    await query(
      `SELECT ar.id, ar.run_id, ar.step_key, ar.decided_by, ar.created_at, s.agent, ar.agent_id,
              ar.installation_id, ar.tool_key, ar.operation_key,
              ar.resource_kind, ar.resource_id, ar.run_hold,
              COALESCE((SELECT jsonb_object_agg(p.key, p.value)
                        FROM jsonb_each(ar.params_safe) p
                        WHERE p.key = ANY($4::text[])), '{}') AS params_safe
       FROM nodrail.action_requests ar
       LEFT JOIN nodrail.run_steps s
         ON s.workspace_id = ar.workspace_id AND s.run_id = ar.run_id
        AND s.step_key = ar.step_key
       WHERE ar.workspace_id = $1 AND ar.run_id IN (${inWindow})
       ORDER BY ar.run_id, ar.run_seq`,
      [gates.length ? paramKeys(gates) : []],
    ),
  );
  return {
    runs,
    steps: steps.map((row) => ({
      id: row.id,
      runId: row.run_id,
      stepKey: row.step_key,
      agent: row.agent,
      agentId: row.agent_id,
      attributes: row.attributes,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      verdict: row.verdict,
      usd: row.usd,
      tokens: row.tokens,
    })),
    actions: actions.map(toAction),
  };
}

/**
 * One environment's reports for the last 7, 30 or 90 days of run activity,
 * explained against the gates and budgets of the version live now.
 */
export async function getReport(
  context: WorkspaceContext,
  environmentSlug: string,
  days: ReportWindow,
): Promise<ReportDto> {
  const environment = await findEnvironment(context, environmentSlug);
  const policy = await storedRunPolicy(context, environment.id);
  const rows = await loadRows(
    context,
    [context.workspaceId, environment.id, days],
    policy.gates,
  );
  return computeReport({ ...rows, ...policy });
}
