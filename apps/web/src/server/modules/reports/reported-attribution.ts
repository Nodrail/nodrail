import "server-only";
import { z } from "zod";
import { seesWholeWorkspace } from "@/contracts/v1/access";
import type { ReportWindow } from "@/contracts/v1/reports";
import { parseRows, type WorkspaceContext } from "@/server/db/context";
import { windowStart } from "@/server/modules/insights/window";

const row = z.object({
  user_id: z.uuid(),
  project_id: z.uuid(),
  machine: z.string(),
  run: z.string(),
  step: z.string(),
  agent: z.string(),
  at: z.date(),
  verdict: z.string().nullable(),
  attributes: z.record(z.string(), z.unknown()),
});

/**
 * Report-only finishes with a known project and machine. A projected receipt
 * belongs to exactly one finish and never serves as gate evidence. Prefer an
 * authoritative finish when the project, reporter, machine, run and step all match.
 */
export async function reportedAttribution(
  context: WorkspaceContext,
  environment: string,
  days: ReportWindow,
) {
  const rows = parseRows(
    row,
    await context.manager.query(
      `WITH finishes AS (
        SELECT DISTINCT ON (e.user_id, e.project_id, e.machine, e.run, e.step)
          e.user_id, e.project_id, e.machine, e.run, e.step, e.agent,
          e.occurred_at, e.details->>'receiptContract' AS contract,
          e.details->>'verdict' AS verdict
        FROM nodrail.reported_events e
        WHERE e.workspace_id = $1 AND e.environment_id = $2
          AND e.occurred_at >= ${windowStart}
          AND e.kind = 'run.event' AND e.source = 'local' AND e.run_event = 'step.finished'
          AND e.project_id IS NOT NULL AND e.machine IS NOT NULL
          AND e.run IS NOT NULL AND e.step IS NOT NULL AND e.agent IS NOT NULL
          AND ($4 OR e.user_id = $5)
        ORDER BY e.user_id, e.project_id, e.machine, e.run, e.step,
          e.occurred_at DESC, e.received_at DESC, e.id DESC
      )
      SELECT f.user_id, f.project_id, f.machine, f.run, f.step, f.agent,
        f.occurred_at AS at, f.verdict,
        coalesce(receipt.attributes, '{}'::jsonb) AS attributes
      FROM finishes f
      LEFT JOIN LATERAL (
        SELECT CASE
          WHEN ce.capture = 'captured' AND ce.validation = 'valid'
            AND ce.projection_validation = 'valid'
          THEN ce.payload ELSE '{}'::jsonb END AS attributes
        FROM nodrail.contract_events ce
        WHERE ce.workspace_id = $1 AND ce.environment_id = $2
          AND ce.authority = 'reported' AND ce.surface = 'receipt'
          AND ce.user_id = f.user_id AND ce.project_id = f.project_id
          AND ce.machine = f.machine AND ce.run = f.run AND ce.step = f.step
          AND ce.agent = f.agent AND ce.contract_digest = f.contract
          AND ce.occurred_at = f.occurred_at
        ORDER BY ce.received_at DESC, ce.id DESC
        LIMIT 1
      ) receipt ON true
      WHERE NOT EXISTS (
        SELECT 1
        FROM nodrail.runs r
        JOIN nodrail.installations i
          ON i.workspace_id = r.workspace_id AND i.id = r.installation_id
        JOIN nodrail.run_steps s
          ON s.workspace_id = r.workspace_id AND s.run_id = r.id
        WHERE r.workspace_id = $1 AND r.environment_id = $2 AND r.key_ref = f.run
          AND i.enrollment_project_id = f.project_id
          AND i.enrollment_owner_id = f.user_id
          AND replace(i.enrollment_machine_id::text, '-', '') = f.machine
          AND s.step_key = f.step AND s.agent = f.agent AND s.finished_at IS NOT NULL
      )`,
      [
        context.workspaceId,
        environment,
        days,
        seesWholeWorkspace(context.role),
        context.principal.userId,
      ],
    ),
  );
  return rows.map(toAttributedStep);
}

function toAttributedStep(step: z.infer<typeof row>) {
  const identity = [step.user_id, step.project_id, step.machine, step.run];
  return {
    id: `reported:${JSON.stringify([...identity, step.step])}`,
    runId: `reported:${JSON.stringify(identity)}`,
    agentId: `project:${step.project_id}:${step.agent.toLowerCase()}`,
    agent: step.agent,
    stepKey: step.step,
    attributes: step.attributes,
    verdict: step.verdict,
    startedAt: null,
    finishedAt: step.at,
    usd: null,
    tokens: null,
  };
}

const localStep = z.object({
  run_id: z.string(),
  /** The reporting project: its enrolled id, else its reported name. */
  project: z.string(),
  step: z.string(),
  agent: z.string(),
  verdict: z.string().nullable(),
  at: z.date(),
  issue: z.string().nullable(),
});
export type ReportedStep = z.infer<typeof localStep>;

export async function reportedSteps(
  context: WorkspaceContext,
  environment: string,
  days: ReportWindow,
) {
  return parseRows(
    localStep,
    await context.manager.query(
      `WITH finishes AS (
       SELECT concat_ws('/', e.user_id, coalesce(e.project_id::text, 'unbound:' || e.project),
                coalesce(e.machine, '-'), e.run) AS run_id,
              coalesce(e.project_id::text, 'unbound:' || e.project) AS project,
              e.step, e.agent, e.details->>'verdict' AS verdict,
              e.occurred_at AS at, e.issue_key AS issue, e.id
       FROM nodrail.reported_events e
       WHERE e.workspace_id = $1 AND e.environment_id = $2
         AND e.occurred_at >= ${windowStart}
         AND e.kind = 'run.event' AND e.source = 'local' AND e.run_event = 'step.finished'
         AND e.run IS NOT NULL AND e.step IS NOT NULL AND e.agent IS NOT NULL
         AND ($4 OR e.user_id = $5)
     )
     SELECT DISTINCT ON (run_id, step) run_id, project, step, agent, verdict, at, issue
     FROM finishes ORDER BY run_id, step, at DESC, id DESC`,
      [
        context.workspaceId,
        environment,
        days,
        seesWholeWorkspace(context.role),
        context.principal.userId,
      ],
    ),
  );
}
