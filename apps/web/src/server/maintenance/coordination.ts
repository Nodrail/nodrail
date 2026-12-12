import "server-only";
import type { EntityManager } from "typeorm";
import { asMaintenance } from "@/server/db/context";
import { flagIdle, type SpendSince } from "@/server/modules/coordination/idle";

// The coordination sweep, run from the same scheduled entry as retention.
// Reads never wait for it: a lease that ran out stops counting at once,
// and admission releases an expired run slot before it counts. The sweep
// writes down what already holds, and removes what is no longer needed.

/** Most rows one statement changes, so a sweep never holds much at once. */
const BATCH = 1000;
/** Ended sessions, old touches and expired locks are kept this long. */
const KEEP_DAYS = 30;

export type { SpendSince };

async function changed(
  manager: EntityManager,
  sql: string,
  params: unknown[] = [],
) {
  const [, count]: [unknown, number] = await manager.query(sql, params);
  return count ?? 0;
}

/**
 * Records the idle flag on each live session with no tool call (or, before
 * its first, since it started) for longer than its environment's
 * `idle_after_seconds`, unless it is still spending tokens. A later tool
 * call clears the flag (heartbeat). Reads don't wait for this: they decide
 * idle from the clock (idle.ts), so how often the sweep runs only limits
 * when the flag is written down.
 */
export function flagIdleSessions(
  manager: EntityManager,
  spendSince?: SpendSince,
) {
  return flagIdle(
    manager,
    { where: "TRUE", params: [], limit: BATCH },
    spendSince,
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

/**
 * Run slots given back a month ago are removed, and then each `run:<ref>`
 * lease left with no slot: a run keeps one lease while it lives, so these
 * are runs long finished. Nothing else of the budget ledger is touched.
 */
async function removeOldSlots(manager: EntityManager) {
  const slots = await changed(
    manager,
    `DELETE FROM nodrail.budget_reservations WHERE id IN (
       SELECT id FROM nodrail.budget_reservations
       WHERE expires_at IS NOT NULL AND state = 'released'
         AND ${older("settled_at")}
       LIMIT ${BATCH}
       FOR UPDATE SKIP LOCKED)`,
  );
  const leases = await changed(
    manager,
    `DELETE FROM nodrail.budget_leases WHERE id IN (
       SELECT l.id FROM nodrail.budget_leases l
       WHERE l.call_key LIKE 'run:%' AND NOT EXISTS (
         SELECT 1 FROM nodrail.budget_reservations r
         WHERE r.workspace_id = l.workspace_id AND r.lease_id = l.id)
       LIMIT ${BATCH})`,
  );
  // Admission no longer makes windows: one no slot holds is removed.
  const windows = await changed(
    manager,
    `DELETE FROM nodrail.budget_windows WHERE id IN (
       SELECT w.id FROM nodrail.budget_windows w
       WHERE w.window_key LIKE 'active-runs:%' AND NOT EXISTS (
         SELECT 1 FROM nodrail.budget_reservations r
         WHERE r.workspace_id = w.workspace_id AND r.window_id = w.id)
       LIMIT ${BATCH})`,
  );
  return { slots, leases, windows };
}

const remove = (manager: EntityManager, table: string, where: string) =>
  changed(
    manager,
    `DELETE FROM nodrail.${table} WHERE id IN (
       SELECT id FROM nodrail.${table} WHERE ${where} LIMIT ${BATCH})`,
  );

/**
 * The scheduled sweep: ends expired sessions and releases their slots,
 * flags idle sessions, removes ended sessions, touches and expired locks a
 * month old, and dispatches and calls whose lease ran out. A session still
 * spending tokens (measured by agent telemetry) is not idle; `spendSince`
 * replaces that test.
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
    // A dispatch whose lease ran out already counts no more.
    const dispatches = await remove(
      manager,
      "active_dispatches",
      "lease_expires_at <= clock_timestamp()",
    );
    const calls = await remove(
      manager,
      "active_calls",
      "lease_expires_at <= clock_timestamp()",
    );
    const { slots, leases, windows } = await removeOldSlots(manager);
    return {
      coordination: {
        ended,
        released,
        idle,
        sessions,
        touches,
        locks,
        dispatches,
        calls,
        slots,
        leases,
        windows,
      },
    };
  });
}
