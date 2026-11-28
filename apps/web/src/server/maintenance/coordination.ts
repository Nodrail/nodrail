import "server-only";
import type { EntityManager } from "typeorm";
import { asMaintenance } from "@/server/db/context";

// The coordination sweep, run from the same scheduled entry as retention.
// Reads never wait for it: a lease that ran out stops counting at once,
// and admission releases an expired run slot before it counts. The sweep
// writes down what already holds, and removes what is no longer needed.

/** Most rows one statement changes, so a sweep never holds much at once. */
const BATCH = 1000;
/** Ended sessions, old touches and expired locks are kept this long. */
const KEEP_DAYS = 30;

/**
 * Tokens a session spent since a time, for not flagging a session that is
 * still working without tool calls. Agent telemetry (M1) measures them;
 * until it is wired, nothing counts as spending.
 */
export type SpendSince = (
  sessionRef: string,
  since: Date,
  workspaceId: string,
) => number | Promise<number>;

const noSpend: SpendSince = () => 0;

async function changed(
  manager: EntityManager,
  sql: string,
  params: unknown[] = [],
) {
  const [, count]: [unknown, number] = await manager.query(sql, params);
  return count ?? 0;
}

/**
 * Flags each live session with no tool call (or, before its first, since it
 * started) for longer than its environment's `idle_after_seconds`, unless it
 * is still spending tokens. A later tool call clears the flag (heartbeat).
 */
export async function flagIdleSessions(
  manager: EntityManager,
  spendSince: SpendSince = noSpend,
) {
  const candidates: {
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
     WHERE s.ended_at IS NULL AND s.idle_flagged_at IS NULL
       AND s.lease_expires_at > clock_timestamp()
       AND clock_timestamp() - COALESCE(s.last_call_at, s.started_at)
           > make_interval(secs => e.idle_after_seconds)
     LIMIT ${BATCH}
     FOR UPDATE OF s SKIP LOCKED`,
  );
  const idle: string[] = [];
  for (const row of candidates) {
    const spent = await spendSince(
      row.session_ref,
      row.since,
      row.workspace_id,
    );
    if (spent <= 0) idle.push(row.id);
  }
  if (!idle.length) return 0;
  return changed(
    manager,
    `UPDATE nodrail.active_sessions SET idle_flagged_at = clock_timestamp()
     WHERE id = ANY($1::uuid[]) AND idle_flagged_at IS NULL`,
    [idle],
  );
}

/** Sessions whose lease ran out without a SessionEnd are ended now. */
function endExpiredSessions(manager: EntityManager) {
  return changed(
    manager,
    `UPDATE nodrail.active_sessions SET ended_at = lease_expires_at
     WHERE id IN (
       SELECT id FROM nodrail.active_sessions
       WHERE ended_at IS NULL AND lease_expires_at <= clock_timestamp()
       LIMIT ${BATCH}
       FOR UPDATE SKIP LOCKED)`,
  );
}

/** Run slots whose lease ran out are released, as the runtime would. */
function releaseExpiredSlots(manager: EntityManager) {
  return changed(
    manager,
    `UPDATE nodrail.budget_reservations
     SET state = 'released', settled_by = 'runtime', settled_at = clock_timestamp()
     WHERE id IN (
       SELECT id FROM nodrail.budget_reservations
       WHERE expires_at IS NOT NULL AND state = 'reserved'
         AND expires_at <= clock_timestamp()
       LIMIT ${BATCH}
       FOR UPDATE SKIP LOCKED)`,
  );
}

const older = (column: string) =>
  `${column} < clock_timestamp() - make_interval(days => ${KEEP_DAYS})`;

const remove = (manager: EntityManager, table: string, where: string) =>
  changed(
    manager,
    `DELETE FROM nodrail.${table} WHERE id IN (
       SELECT id FROM nodrail.${table} WHERE ${where} LIMIT ${BATCH})`,
  );

/**
 * The scheduled sweep: ends expired sessions and releases their slots,
 * flags idle sessions, and removes ended sessions, touches and expired
 * locks a month old. `spendSince` is where measured spend joins (M1/M6).
 */
export async function sweepCoordination(spendSince?: SpendSince) {
  return asMaintenance(async (manager) => {
    const ended = await endExpiredSessions(manager);
    const released = await releaseExpiredSlots(manager);
    const idle = await flagIdleSessions(manager, spendSince);
    const sessions = await remove(
      manager,
      "active_sessions",
      `ended_at IS NOT NULL AND ${older("ended_at")}`,
    );
    const touches = await remove(manager, "run_touches", older("last_at"));
    const locks = await remove(manager, "path_locks", older("expires_at"));
    return {
      coordination: { ended, released, idle, sessions, touches, locks },
    };
  });
}
