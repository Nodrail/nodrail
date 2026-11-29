import "server-only";
import type { EntityManager } from "typeorm";
import { effectiveUsage } from "@/server/modules/usage/effective";

// When a session is idle, decided in one place and from the clock: no tool
// call (or, before its first, none since it started) for longer than its
// environment's `idle_after_seconds`, and no tokens spent meanwhile. A
// session gone quiet sends nothing more, so nothing can wait for a
// heartbeat or the sweep to say so: reads ask IDLE_SQL themselves. The
// threshold is always shorter than the lease (contracts/v1/coordination),
// so a quiet session reads idle before it stops being active. The flag a
// heartbeat or the sweep writes (`idle_flagged_at`) records the same
// predicate; reads never depend on it.

/**
 * Whether a session spent tokens since a time, as SQL over the session row
 * (an alias of `active_sessions`) and that time (an SQL expression), for not
 * calling idle a session that still works without tool calls. SQL, not a
 * callback, because reads decide idle inside their own statements (run
 * summaries embed RUN_ACTIVITY_SQL).
 */
export type SpendSince = (session: string, since: string) => string;

/**
 * Agent telemetry (M1), wired in M6: the session's measured usage, read
 * through effectiveUsage() like every other reader, has tokens in a point
 * that grew after `since`. A delta point or an event covers its own window,
 * so it grew at its end. A cumulative total is replaced on every export,
 * spent or not, so its end says nothing about spending; its `grew_at`
 * moves only when the total rose (usage/ingest.ts). So a session exporting
 * cumulative counters only reads as spending while its totals still rise.
 */
export const measuredSpend: SpendSince = (session, since) => `EXISTS (
  WITH effective AS (${effectiveUsage(
    `p.workspace_id = ${session}.workspace_id
     AND p.environment_id = ${session}.environment_id
     AND p.session_ref = ${session}.session_ref`,
    "p.grew_at, p.tokens",
  )})
  SELECT 1 FROM effective p
  WHERE p.grew_at > ${since} AND p.tokens > 0)`;

/**
 * Session `s` (in environment `e`, read for its threshold) is idle now.
 * `e` is an alias the caller joins, or a subquery of its own when omitted.
 */
export function IDLE_SQL(
  s: string,
  e?: string,
  spendSince: SpendSince = measuredSpend,
) {
  const since = `COALESCE(${s}.last_call_at, ${s}.started_at)`;
  const threshold = e
    ? `${e}.idle_after_seconds`
    : `(SELECT e.idle_after_seconds FROM nodrail.environments e
        WHERE e.workspace_id = ${s}.workspace_id AND e.id = ${s}.environment_id)`;
  return `(clock_timestamp() - ${since} > make_interval(secs => ${threshold})
    AND NOT (${spendSince(s, since)}))`;
}

/**
 * Records the idle flag on the sessions `where` picks (SQL over `s`, with
 * `params` from $1) that are live, not flagged yet and idle now: at most
 * `limit`, skipping any another flagging holds. How many it flagged.
 */
export async function flagIdle(
  manager: EntityManager,
  pick: { where: string; params: unknown[]; limit: number },
  spendSince: SpendSince = measuredSpend,
) {
  const [, count]: [unknown, number] = await manager.query(
    `UPDATE nodrail.active_sessions SET idle_flagged_at = clock_timestamp()
     WHERE id IN (
       SELECT s.id FROM nodrail.active_sessions s
       JOIN nodrail.environments e
         ON e.workspace_id = s.workspace_id AND e.id = s.environment_id
       WHERE s.ended_at IS NULL AND s.idle_flagged_at IS NULL
         AND s.lease_expires_at > clock_timestamp()
         AND ${IDLE_SQL("s", "e", spendSince)} AND (${pick.where})
       LIMIT ${pick.limit}
       FOR UPDATE OF s SKIP LOCKED)`,
    pick.params,
  );
  return count ?? 0;
}
