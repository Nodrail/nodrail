import "server-only";
import type { EntityManager } from "typeorm";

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
 * Whether a session spent tokens since a time, as SQL over the session's
 * ref and that time (both SQL expressions), for not calling idle a session
 * that still works without tool calls. Agent telemetry (M1) measures them;
 * until it is wired (M6, as `measuredSpend`, through `effectiveUsage()`),
 * nothing counts as spending. SQL, not a callback, because reads decide
 * idle inside their own statements (run summaries embed RUN_ACTIVITY_SQL).
 */
export type SpendSince = (sessionRef: string, since: string) => string;

const noSpend: SpendSince = () => "FALSE";

/** What reads, the heartbeat and the sweep all use, unless told otherwise. */
export const measuredSpend: SpendSince = noSpend;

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
    AND NOT (${spendSince(`${s}.session_ref`, since)}))`;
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
