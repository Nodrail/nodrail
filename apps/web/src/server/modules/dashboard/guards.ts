import "server-only";
import { z } from "zod";
import {
  RUN_GUARD_EVENTS_LIMIT,
  STUCK_GUARD_WINDOW_MINUTES,
  type RunGuardEventDto,
} from "@/contracts/v1/dashboard";
import { parseRows, type WorkspaceContext } from "@/server/db/context";

// What loop guards (M4) did, read from what decisions already record. A
// guard's denial is recorded two ways: Cloud's own decision has the
// `denied_by_guard` code and the guard's logical id, and a call the hook
// decided on its host is a denial naming the guard by the id its file
// declares. A guard with `then: stop_run` also records the run's stop.
// Guards are named by their declared ids, as the hook names them.

/**
 * Each guard denial among the action requests `where` picks (SQL over
 * `ar`, with the caller's parameters): its run, the guard, and when it
 * denied, which is when Cloud decided, or when the hook decided on its
 * host. `since` (an SQL time), when given, keeps the denials made since
 * then, by that time and not by when the request reached Cloud: a host's
 * report can arrive late (buffered or retried). Every denial is recorded
 * no earlier than it was made, so `ar.created_at >= since` holds for each
 * one kept, and is kept as the bound the index reads.
 */
const GUARD_DENIALS = (where: string, since?: string) => `
  SELECT ar.run_id,
         COALESCE(pv.run_policy->'guardKeys'->>e.matched_logical_rule_id::text,
                  e.matched_logical_rule_id::text) AS guard,
         e.occurred_at AS at
  FROM nodrail.action_requests ar
  JOIN nodrail.audit_events e
    ON e.workspace_id = ar.workspace_id AND e.action_request_id = ar.id
   AND e.decision_code = 'denied_by_guard'
   AND e.matched_logical_rule_id IS NOT NULL
   ${since ? `AND e.occurred_at >= ${since}` : ""}
  LEFT JOIN nodrail.policy_versions pv
    ON pv.workspace_id = e.workspace_id AND pv.id = e.policy_version_id
  WHERE ${where}
  UNION ALL
  SELECT ar.run_id, ar.host_rule_id, ar.host_decided_at
  FROM nodrail.action_requests ar
  JOIN nodrail.policy_versions pv
    ON pv.workspace_id = ar.workspace_id AND pv.id = ar.initial_policy_version_id
  WHERE ${where} AND ar.decided_by = 'host' AND ar.initial_evaluation = 'denied'
    ${since ? `AND ar.host_decided_at >= ${since}` : ""}
    AND EXISTS (SELECT 1 FROM jsonb_each_text(pv.run_policy->'guardKeys') g
                WHERE g.value = ar.host_rule_id)`;

const eventRow = z.object({
  id: z.string(),
  kind: z.enum(["denied", "stopped"]),
  at: z.date(),
});

/**
 * What the run's loop guards did, the newest first: each call one denied,
 * and each time one stopped the run (resumed since or not).
 */
export async function runGuardEvents(
  context: WorkspaceContext,
  runId: string,
): Promise<RunGuardEventDto[]> {
  const rows = parseRows(
    eventRow,
    await context.manager.query(
      `SELECT d.guard AS id, 'denied' AS kind, d.at
       FROM (${GUARD_DENIALS("ar.workspace_id = $1 AND ar.run_id = $2")}) d
       UNION ALL
       SELECT e.payload_safe->>'guard', 'stopped', e.occurred_at
       FROM nodrail.audit_events e
       WHERE e.workspace_id = $1 AND e.event_type = 'run.stopped'
         AND e.payload_safe->>'run' = $2::text
         AND e.payload_safe->>'guard' IS NOT NULL
       ORDER BY at DESC, id
       LIMIT ${RUN_GUARD_EVENTS_LIMIT}`,
      [context.workspaceId, runId],
    ),
  );
  return rows.map((row) => ({ ...row, at: row.at.toISOString() }));
}

const guardedRunRow = z.object({
  run_id: z.uuid(),
  key: z.string(),
  key_ref: z.string(),
  guard: z.string(),
  at: z.date(),
});

/** The start of the window a guard's denial makes a run stuck in ($3). */
const SINCE = "clock_timestamp() - make_interval(mins => $3)";

/**
 * Connected runs in the environment a loop guard denied a call of in the
 * last hour, by when it denied, with the guard that denied last and when.
 */
export async function recentlyGuardedRuns(
  context: WorkspaceContext,
  environmentId: string,
) {
  return parseRows(
    guardedRunRow,
    await context.manager.query(
      `SELECT r.id AS run_id, r.key, r.key_ref, g.guard, g.at
       FROM (
         SELECT d.run_id, (array_agg(d.guard ORDER BY d.at DESC))[1] AS guard,
                max(d.at) AS at
         FROM (${GUARD_DENIALS(
           `ar.workspace_id = $1 AND ar.environment_id = $2
            AND ar.run_id IS NOT NULL AND ar.created_at >= ${SINCE}`,
           SINCE,
         )}) d
         GROUP BY d.run_id
       ) g
       JOIN nodrail.runs r ON r.workspace_id = $1 AND r.id = g.run_id
       ORDER BY g.at DESC, r.id`,
      [context.workspaceId, environmentId, STUCK_GUARD_WINDOW_MINUTES],
    ),
  );
}
