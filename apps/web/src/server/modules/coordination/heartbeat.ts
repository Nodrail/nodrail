import "server-only";
import {
  ACTIVE_LEASE_SECONDS,
  type HeartbeatEvent,
} from "@/contracts/v1/coordination";
import type { RuntimeContext } from "@/server/db/context";
import { flagIdle } from "./idle";
import { RUN_LEASE, connectedRun, hostOf, leaseEnd, runRefOf } from "./refs";

export type Beat = {
  /** The run's key, as the hook computes it. */
  run: string;
  /** The session id's digest. */
  session: string;
  event?: HeartbeatEvent;
  /** The access check's call key, which names the host. */
  call?: string;
  /** The issue the run works on (`ENG-123`), as the hook said. */
  issue?: string;
  /** The call starts a subagent: the only call a grouped run limit counts. */
  dispatch?: boolean;
};

/**
 * One sign of life from a session: it is active for another lease from
 * now. A PreToolUse is a tool call, which also clears the idle flag; any
 * other beat (a start, a prompt, a notice, a stop) records the flag when
 * the session is idle by then (reads decide idle from the clock, idle.ts);
 * a SessionEnd ends it, and when no other session works in the run, its
 * run slots and path locks are given back at once rather than at lease
 * expiry.
 */
export async function heartbeat(context: RuntimeContext, beat: Beat) {
  const { manager, workspaceId, environmentId, installationId } = context;
  const runRef = runRefOf(beat.run);
  const runId = await connectedRun(context, beat.run);
  const called = beat.event === "PreToolUse";
  const ended = beat.event === "SessionEnd";
  await manager.query(
    `INSERT INTO nodrail.active_sessions AS s
       (workspace_id, environment_id, installation_id, agent_id, project_id,
        user_id, session_ref, run_ref, run_id, host, last_call_at,
        lease_expires_at, ended_at, issue_key)
     SELECT $1, $2, $3, $4, $5, i.enrollment_owner_id, $6, $7, $8, $9,
            CASE WHEN $10 THEN clock_timestamp() END,
            ${leaseEnd(ACTIVE_LEASE_SECONDS)},
            CASE WHEN $11 THEN clock_timestamp() END, $12
     FROM nodrail.installations i
     WHERE i.workspace_id = $1 AND i.id = $3
     ON CONFLICT (workspace_id, installation_id, session_ref) DO UPDATE SET
       run_ref = EXCLUDED.run_ref,
       run_id = CASE WHEN s.run_ref = EXCLUDED.run_ref
                     THEN COALESCE(EXCLUDED.run_id, s.run_id)
                     ELSE EXCLUDED.run_id END,
       issue_key = CASE WHEN s.run_ref = EXCLUDED.run_ref
                        THEN COALESCE(EXCLUDED.issue_key, s.issue_key)
                        ELSE EXCLUDED.issue_key END,
       project_id = EXCLUDED.project_id,
       host = EXCLUDED.host,
       last_seen_at = clock_timestamp(),
       last_call_at = COALESCE(EXCLUDED.last_call_at, s.last_call_at),
       lease_expires_at = EXCLUDED.lease_expires_at,
       ended_at = EXCLUDED.ended_at,
       idle_flagged_at = CASE WHEN $10 THEN NULL ELSE s.idle_flagged_at END`,
    [
      workspaceId,
      environmentId,
      installationId,
      context.agentId,
      context.enrollmentProjectId ?? null,
      beat.session,
      runRef,
      runId,
      hostOf(beat.call),
      called,
      ended,
      beat.issue ?? null,
    ],
  );
  if (ended) return releaseIfDone(context, runRef);
  await extendLocks(context, runRef);
  // Alive with no tool call: record the flag once that is idle.
  if (!called)
    await flagIdle(manager, {
      where:
        "s.workspace_id = $1 AND s.installation_id = $2 AND s.session_ref = $3",
      params: [workspaceId, installationId, beat.session],
      limit: 1,
    });
}

/** A run's path locks stay held while it is active. */
async function extendLocks(context: RuntimeContext, runRef: string) {
  await context.manager.query(
    `UPDATE nodrail.path_locks SET expires_at = ${leaseEnd(ACTIVE_LEASE_SECONDS)}
     WHERE workspace_id = $1 AND environment_id = $2 AND run_ref = $3
       AND expires_at > clock_timestamp()`,
    [context.workspaceId, context.environmentId, runRef],
  );
}

/** With no session left in the run, its slots and locks are free now. */
async function releaseIfDone(context: RuntimeContext, runRef: string) {
  const { manager, workspaceId, environmentId } = context;
  const [live]: { live: boolean }[] = await manager.query(
    `SELECT EXISTS (
       SELECT 1 FROM nodrail.active_sessions
       WHERE workspace_id = $1 AND environment_id = $2 AND run_ref = $3
         AND ended_at IS NULL AND lease_expires_at > clock_timestamp()
     ) AS live`,
    [workspaceId, environmentId, runRef],
  );
  if (live?.live) return;
  await releaseRunSlots(context, runRef);
  await manager.query(
    `DELETE FROM nodrail.path_locks
     WHERE workspace_id = $1 AND environment_id = $2 AND run_ref = $3`,
    [workspaceId, environmentId, runRef],
  );
}

/** Settles a run's open `max_active_runs` slots as released by the runtime. */
export async function releaseRunSlots(context: RuntimeContext, runRef: string) {
  const lease = RUN_LEASE(runRef);
  await context.manager.query(
    `UPDATE nodrail.budget_reservations r
     SET state = 'released', settled_by = 'runtime', settled_at = clock_timestamp()
     FROM nodrail.budget_leases l
     WHERE r.workspace_id = $1 AND r.environment_id = $2
       AND r.expires_at IS NOT NULL AND r.state = 'reserved'
       AND l.workspace_id = r.workspace_id AND l.id = r.lease_id
       AND (l.call_key = $3 OR l.call_key LIKE $4)`,
    [context.workspaceId, context.environmentId, lease.exact, lease.later],
  );
}
