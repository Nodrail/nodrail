import "server-only";
import { z } from "zod";
import type { RunSummaryDto } from "@/contracts/v1/runs";
import {
  runResumeBody,
  runStopBody,
  runtimeRunStopBody,
  type RunStopDto,
  type RunStoppedDto,
} from "@/contracts/v1/stops";
import {
  AppError,
  parseInput,
  parseRows,
  requireCapability,
  type RuntimeContext,
  type WorkspaceContext,
} from "@/server/db/context";
import { recordAudit, recordRuntimeDecision } from "@/server/modules/audit";
import { getRunSummary } from "@/server/modules/runs";
import { findEnvironment } from "@/server/modules/workspaces";
import { runStoppedEvent } from "@/server/notifications/webhook-events";
import { stopColumns, stopRow, toStop } from "./columns";

export { stopColumns, stopRow, toStop } from "./columns";
export { recordStopDenial } from "./denials";

// A kill switch for one run (M4). While a run is stopped, the access check
// tells the run's hook so, and the hook denies every call in it before the
// rules; nothing waits, and a person resumes it here.

const lockedRow = z.object({ id: z.uuid(), ...stopRow });

/** The run in this environment, locked so a stop and a resume never cross. */
async function lockRun(
  context: WorkspaceContext,
  environmentSlug: string,
  runId: string,
) {
  if (!z.uuid().safeParse(runId).success) throw new AppError("NOT_FOUND");
  const environment = await findEnvironment(context, environmentSlug);
  const [row] = parseRows(
    lockedRow,
    await context.manager.query(
      `SELECT r.id, ${stopColumns}
       FROM nodrail.runs r
       WHERE r.workspace_id = $1 AND r.environment_id = $2 AND r.id = $3
       FOR NO KEY UPDATE OF r`,
      [context.workspaceId, environment.id, runId],
    ),
  );
  if (!row) throw new AppError("NOT_FOUND");
  return { row, environment };
}

/**
 * Stops a run: every call in it is denied, whatever the rules say, until a
 * person resumes it. A run already stopped stays stopped as it was, so the
 * first reason, and who gave it, stand.
 */
export async function stopRun(
  context: WorkspaceContext,
  environmentSlug: string,
  runId: string,
  body: unknown,
): Promise<RunStopDto> {
  requireCapability(context, "agents:manage");
  const { reason } = parseInput(runStopBody, body);
  const { row, environment } = await lockRun(context, environmentSlug, runId);
  const current = toStop(row);
  if (current) return current;
  const [updated]: [unknown[], number] = await context.manager.query(
    `UPDATE nodrail.runs r
     SET stopped_at = clock_timestamp(), stopped_by = $3, stop_reason = $4,
         stopped_by_guard = NULL
     WHERE r.workspace_id = $1 AND r.id = $2
     RETURNING ${stopColumns}`,
    [context.workspaceId, runId, context.principal.userId, reason],
  );
  const [stopped] = parseRows(z.object(stopRow), updated);
  await recordAudit(context, {
    eventType: "run.stopped",
    decisionCode: "run_stopped",
    environmentId: environment.id,
    payload: { run: runId, reason },
  });
  await runStoppedEvent(context, {
    environmentId: environment.id,
    runId,
    by: "person",
    reason,
  });
  return toStop(stopped!)!;
}

/** Resumes a stopped run, so the rules decide its calls again. */
export async function resumeRun(
  context: WorkspaceContext,
  environmentSlug: string,
  runId: string,
  body: unknown,
): Promise<RunSummaryDto> {
  requireCapability(context, "agents:manage");
  parseInput(runResumeBody, body ?? {});
  const { row, environment } = await lockRun(context, environmentSlug, runId);
  if (row.stopped_at) {
    await context.manager.query(
      `UPDATE nodrail.runs
       SET stopped_at = NULL, stopped_by = NULL, stop_reason = NULL,
           stopped_by_guard = NULL
       WHERE workspace_id = $1 AND id = $2`,
      [context.workspaceId, runId],
    );
    await recordAudit(context, {
      eventType: "run.resumed",
      decisionCode: "run_resumed",
      environmentId: environment.id,
      payload: { run: runId, reason: row.stop_reason },
    });
  }
  return getRunSummary(context, environmentSlug, runId);
}

/**
 * The access check's answer for the call's run: its stop, or null when it
 * runs or this installation has no run by that key.
 */
export async function runStop(
  context: RuntimeContext,
  run: string | null | undefined,
): Promise<RunStoppedDto | null> {
  if (!run) return null;
  const [row] = parseRows(
    z.object(stopRow),
    await context.manager.query(
      `SELECT ${stopColumns}
       FROM nodrail.runs r
       WHERE r.workspace_id = $1 AND r.environment_id = $2
         AND r.installation_id = $3 AND r.key = $4 AND r.stopped_at IS NOT NULL`,
      [context.workspaceId, context.environmentId, context.installationId, run],
    ),
  );
  const stop = row ? toStop(row) : null;
  if (!stop) return null;
  return {
    at: stop.at,
    reason: stop.reason,
    ...(stop.by.kind === "guard"
      ? { by: "guard" as const, guard: stop.by.guard }
      : { by: "person" as const }),
  };
}

/**
 * A loop guard with `then: stop_run` stopped a run on the host. The run is
 * created if the control plane hasn't seen it yet, and a run already
 * stopped stays as it was.
 */
export async function guardStopRun(context: RuntimeContext, body: unknown) {
  const { run, guard, reason } = parseInput(runtimeRunStopBody, body);
  const { manager, workspaceId, environmentId, installationId } = context;
  const [row]: { id: string }[] = await manager.query(
    `INSERT INTO nodrail.runs (workspace_id, environment_id, installation_id, key)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (workspace_id, environment_id, installation_id, key) DO UPDATE
     SET last_activity_at = clock_timestamp()
     RETURNING id`,
    [workspaceId, environmentId, installationId, run],
  );
  if (!row) throw new AppError("BUSY");
  const changed = await stopByGuard(context, row.id, { guard, reason });
  return { stopped: true, changed };
}

/**
 * A loop guard stops a run, on its host or here: `stopped_by_guard` names
 * it, and the reason is what it found, never a call's input. A run already
 * stopped stays as it was. Whether this stopped it.
 */
export async function stopByGuard(
  context: RuntimeContext,
  runId: string,
  { guard, reason }: { guard: string; reason: string },
) {
  const { manager, workspaceId, environmentId } = context;
  const [changed]: [unknown[], number] = await manager.query(
    `UPDATE nodrail.runs
     SET stopped_at = clock_timestamp(), stopped_by = NULL, stop_reason = $3,
         stopped_by_guard = $4
     WHERE workspace_id = $1 AND id = $2 AND stopped_at IS NULL
     RETURNING id`,
    [workspaceId, runId, reason, guard],
  );
  if (changed.length)
    await recordRuntimeDecision(context, {
      eventType: "run.stopped",
      decisionCode: "run_stopped",
      agentId: context.agentId,
      environmentId,
      payload: { run: runId, reason, guard },
    });
  if (changed.length)
    await runStoppedEvent(context, {
      environmentId,
      runId,
      by: "guard",
      guard,
      reason,
    });
  return changed.length > 0;
}
