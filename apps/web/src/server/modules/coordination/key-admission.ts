import "server-only";
import { limitKey, type RunLimit } from "@nodrail/sdk";
import type { RuntimeContext } from "@/server/db/context";
import type { RunLimitRefusal } from "./admission";
import type { Beat } from "./heartbeat";
import { shownRun } from "./refs";
import { lockWindow } from "./windows";

// A run limit `across: key.<name>` counts sessions, not runs: the live
// sessions of the environment whose run has the call's value for that key
// (active_sessions.keys), whatever their run, so a second session on the
// same branch is refused too. The registry is the count; nothing is
// reserved. Its window (`active-runs:key:<name>=<value>`) is only what new
// sessions with the value queue on, so two can't both take the last place.

/** The other live sessions with a value ahead of this one, oldest first. */
type KeyStanding = {
  /** This session is live with the value already. */
  mine: boolean;
  ahead: {
    key: string | null;
    run_ref: string;
    idle_seconds: number;
    expires_in_seconds: number;
  }[];
};

/**
 * Where a value stands for this session: whether it is live with it
 * already, and the environment's other live sessions with it that started
 * before it (all of them, for a session not live with it yet). A session
 * whose run was stopped has let go: its calls are refused anyway.
 */
async function keyStanding(
  context: RuntimeContext,
  beat: Beat,
  value: Record<string, string>,
): Promise<KeyStanding> {
  const { manager, workspaceId, environmentId, installationId } = context;
  const live = `s.workspace_id = $1 AND s.environment_id = $2
    AND s.keys @> $3::jsonb AND s.ended_at IS NULL
    AND s.lease_expires_at > clock_timestamp()`;
  const [mine]: { id: string }[] = await manager.query(
    `SELECT s.id FROM nodrail.active_sessions s
     WHERE ${live} AND s.installation_id = $4 AND s.session_ref = $5`,
    [workspaceId, environmentId, value, installationId, beat.session],
  );
  const ahead: KeyStanding["ahead"] = await manager.query(
    `SELECT r.key, s.run_ref,
            EXTRACT(EPOCH FROM clock_timestamp() - s.last_seen_at)::float8 AS idle_seconds,
            EXTRACT(EPOCH FROM s.lease_expires_at - clock_timestamp())::float8 AS expires_in_seconds
     FROM nodrail.active_sessions s
     LEFT JOIN nodrail.runs r
       ON r.workspace_id = s.workspace_id AND r.id = s.run_id
     WHERE ${live}
       AND NOT (s.installation_id = $4 AND s.session_ref = $5)
       AND r.stopped_at IS NULL
       AND ($6::uuid IS NULL OR (s.started_at, s.id) < (
         SELECT m.started_at, m.id FROM nodrail.active_sessions m
         WHERE m.workspace_id = $1 AND m.id = $6))
     ORDER BY s.started_at, s.id`,
    [
      workspaceId,
      environmentId,
      value,
      installationId,
      beat.session,
      mine?.id ?? null,
    ],
  );
  return { mine: !!mine, ahead };
}

/**
 * A limit per key for this session: null when it has room, or names the
 * oldest live session with the value. A session among the first `max` live
 * ones is let in again without queueing; a new one queues on the value's
 * window, so two new sessions can't both take its last place. A run with
 * no value for the key isn't counted, unless the limit requires one.
 */
export async function admitPerKey(
  context: RuntimeContext,
  beat: Beat,
  limit: RunLimit,
): Promise<RunLimitRefusal | null> {
  const { id, max, across } = limit;
  const name = limitKey(limit)!;
  const value = beat.keys?.[name];
  if (!value)
    return limit.require_key
      ? { id, max, active: 0, across, missing_key: true }
      : null;
  const pair = { [name]: value };
  let standing = await keyStanding(context, beat, pair);
  if (!standing.mine && standing.ahead.length < max) {
    await lockWindow(context, limit, `${name}=${value}`);
    standing = await keyStanding(context, beat, pair);
  }
  if (standing.ahead.length < max) return null;
  const [oldest] = standing.ahead;
  return {
    id,
    max,
    active: standing.ahead.length,
    across,
    key: value,
    ...(oldest
      ? {
          holder: {
            run: shownRun(oldest.key, oldest.run_ref),
            idle_seconds: Math.max(0, Math.round(oldest.idle_seconds)),
            expires_in_seconds: Math.max(
              0,
              Math.round(oldest.expires_in_seconds),
            ),
          },
        }
      : {}),
  };
}
