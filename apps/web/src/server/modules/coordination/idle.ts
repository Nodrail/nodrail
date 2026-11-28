import "server-only";
import type { EntityManager } from "typeorm";

// When a session is idle, decided in one place: a heartbeat that is no
// tool call (a prompt, a notice, a stop) asks it for its own session, and
// the scheduled sweep for every live one. Reads only show the flag this
// sets, so the API and the console never call a session idle that is
// still spending tokens, however often the sweep runs.

/**
 * Tokens a session spent since a time, for not flagging a session that is
 * still working without tool calls. Agent telemetry (M1) measures them;
 * until it is wired (M6, as `measuredSpend`), nothing counts as spending.
 */
export type SpendSince = (
  sessionRef: string,
  since: Date,
  workspaceId: string,
  manager: EntityManager,
) => number | Promise<number>;

const noSpend: SpendSince = () => 0;

/** What the heartbeat and the sweep both use, unless told otherwise. */
export const measuredSpend: SpendSince = noSpend;

/**
 * A live session not flagged yet, with no tool call (or, before the first,
 * since it started) for longer than its environment's `idle_after_seconds`.
 * `s` is the session, `e` its environment.
 */
const DUE = `s.ended_at IS NULL AND s.idle_flagged_at IS NULL
  AND s.lease_expires_at > clock_timestamp()
  AND clock_timestamp() - COALESCE(s.last_call_at, s.started_at)
      > make_interval(secs => e.idle_after_seconds)`;

/**
 * Flags the sessions `where` picks (SQL over `s`, with `params` from $1)
 * that are due and spent nothing since their last call: at most `limit`,
 * skipping any another flagging holds. How many it flagged.
 */
export async function flagIdle(
  manager: EntityManager,
  pick: { where: string; params: unknown[]; limit: number },
  spendSince: SpendSince = measuredSpend,
) {
  const due: {
    id: string;
    workspace_id: string;
    session_ref: string;
    since: Date;
  }[] = await manager.query(
    `SELECT s.id, s.workspace_id, s.session_ref,
            COALESCE(s.last_call_at, s.started_at) AS since
     FROM nodrail.active_sessions s
     JOIN nodrail.environments e
       ON e.workspace_id = s.workspace_id AND e.id = s.environment_id
     WHERE ${DUE} AND (${pick.where})
     LIMIT ${pick.limit}
     FOR UPDATE OF s SKIP LOCKED`,
    pick.params,
  );
  const idle: string[] = [];
  for (const row of due) {
    const spent = await spendSince(
      row.session_ref,
      row.since,
      row.workspace_id,
      manager,
    );
    if (spent <= 0) idle.push(row.id);
  }
  if (!idle.length) return 0;
  const [, count]: [unknown, number] = await manager.query(
    `UPDATE nodrail.active_sessions SET idle_flagged_at = clock_timestamp()
     WHERE id = ANY($1::uuid[]) AND idle_flagged_at IS NULL`,
    [idle],
  );
  return count ?? 0;
}
