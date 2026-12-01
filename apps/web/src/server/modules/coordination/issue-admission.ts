import "server-only";
import type { RunLimit } from "@nodrail/sdk";
import type { RuntimeContext } from "@/server/db/context";
import type { RunLimitRefusal } from "./admission";
import type { Beat } from "./heartbeat";
import { shownRun } from "./refs";
import { lockWindow } from "./windows";

// A run limit `across: issue` counts sessions, not runs: the live sessions
// of the environment working on the call's issue (active_sessions.issue_key),
// whatever their run, so a second session on the same branch is refused
// too. The registry is the count; nothing is reserved. Its window
// (`active-runs:issue:<key>`) is only what new sessions of the issue queue
// on, so two can't both take the last place.

/** The other live sessions of an issue ahead of this one, oldest first. */
type IssueStanding = {
  /** This session is live on the issue already. */
  mine: boolean;
  ahead: {
    key: string | null;
    run_ref: string;
    idle_seconds: number;
    expires_in_seconds: number;
  }[];
};

/**
 * Where an issue stands for this session: whether it is live on the issue
 * already, and the environment's other live sessions on it that started
 * before it (all of them, for a session not live on it yet). A session
 * whose run was stopped has let go: its calls are refused anyway.
 */
async function issueStanding(
  context: RuntimeContext,
  beat: Beat,
  issue: string,
): Promise<IssueStanding> {
  const { manager, workspaceId, environmentId, installationId } = context;
  const live = `s.workspace_id = $1 AND s.environment_id = $2
    AND s.issue_key = $3 AND s.ended_at IS NULL
    AND s.lease_expires_at > clock_timestamp()`;
  const [mine]: { id: string }[] = await manager.query(
    `SELECT s.id FROM nodrail.active_sessions s
     WHERE ${live} AND s.installation_id = $4 AND s.session_ref = $5`,
    [workspaceId, environmentId, issue, installationId, beat.session],
  );
  const ahead: IssueStanding["ahead"] = await manager.query(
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
      issue,
      installationId,
      beat.session,
      mine?.id ?? null,
    ],
  );
  return { mine: !!mine, ahead };
}

/**
 * A limit per issue for this session: null when it has room, or names the
 * oldest live session on the issue. A session among the first `max` live
 * ones is let in again without queueing; a new one queues on the issue's
 * window, so two new sessions can't both take its last place. A run with
 * no issue key isn't counted, unless the limit requires one.
 */
export async function admitPerIssue(
  context: RuntimeContext,
  beat: Beat,
  limit: RunLimit,
): Promise<RunLimitRefusal | null> {
  const { id, max } = limit;
  const issue = beat.issue;
  if (!issue)
    return limit.require_issue
      ? { id, max, active: 0, across: "issue", missing_issue: true }
      : null;
  let standing = await issueStanding(context, beat, issue);
  if (!standing.mine && standing.ahead.length < max) {
    await lockWindow(context, limit, issue);
    standing = await issueStanding(context, beat, issue);
  }
  if (standing.ahead.length < max) return null;
  const [oldest] = standing.ahead;
  return {
    id,
    max,
    active: standing.ahead.length,
    across: "issue",
    issue,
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
