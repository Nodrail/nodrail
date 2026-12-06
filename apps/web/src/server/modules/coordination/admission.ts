import "server-only";
import { fingerprint } from "@nodrail/sdk/protocol";
import type { RunLimit } from "@nodrail/sdk";
import { ACTIVE_LEASE_SECONDS } from "@/contracts/v1/coordination";
import { AppError, type RuntimeContext } from "@/server/db/context";
import { liveRunPolicy } from "@/server/modules/runs/history";
import {
  liveRevision,
  pinnedRevision,
} from "@/server/modules/runtime/policy-revision";
import type { Beat } from "./heartbeat";
import { admitPerIssue } from "./issue-admission";
import { RUN_LEASE, leaseEnd, runRefOf } from "./refs";
import { knownWindow, lockWindow } from "./windows";

// Admission for `max_active_runs`: one slot per run in each run limit's
// window (`active-runs:<project id | environment>`), held as a budget
// reservation on a lease keyed `run:<run_ref>`. A slot counts while it is
// reserved and its lease hasn't expired; heartbeats move the lease forward,
// and a slot whose lease ran out is released before anyone is counted. A
// run the registry shows active without a slot (it was working before the
// limit was published) counts too, so a new limit holds at once.
// A limit `across: issue` counts sessions instead (issue-admission.ts).

/** What the access check answers when a run limit is full. */
export type RunLimitRefusal = {
  id: string;
  max: number;
  active: number;
  across: RunLimit["across"];
  /** Per issue: the issue whose live sessions fill the limit. */
  issue?: string;
  /** Per issue: the oldest of those sessions, which holds its place. */
  holder?: {
    run: string | null;
    idle_seconds: number;
    expires_in_seconds: number;
  };
  /** Per issue, with `require_issue`: the call's run has no issue key. */
  missing_issue?: true;
  unsupported_group_by?: string;
};

/** Whether the run is let in: the limit that refuses it, and one that only warns. */
export type Admission = {
  refused: RunLimitRefusal | null;
  warned: RunLimitRefusal | null;
};

/** A grouped limit is reported until validated brief fields reach admission. */
const unsupportedGroupBy = (limit: RunLimit): RunLimitRefusal => ({
  id: limit.id,
  max: limit.max,
  active: 0,
  across: limit.across,
  unsupported_group_by: limit.group_by!.brief,
});

/**
 * Grouped limits count subagent dispatches, never runs: they say nothing of
 * any other call, nor of a heartbeat. A dispatch fails closed until
 * admission receives brief attributes, or is warned of in `mode: warn`.
 */
function groupedRefusal(
  limits: RunLimit[],
  warned: RunLimitRefusal[],
  dispatch: boolean,
): RunLimitRefusal | null {
  if (!dispatch) return null;
  const grouped = limits.filter((item) => item.group_by);
  const blocked = grouped.find((limit) => limit.mode !== "warn");
  if (blocked) return unsupportedGroupBy(blocked);
  warned.push(...grouped.map(unsupportedGroupBy));
  return null;
}

/** Admit legacy per-issue limits in sequence, preserving their lock order. */
async function issueRefusal(
  context: RuntimeContext,
  beat: Beat,
  limits: RunLimit[],
  refuses: (limit: RunLimit, full: RunLimitRefusal) => boolean,
): Promise<RunLimitRefusal | null> {
  for (const limit of limits.filter((item) => item.across === "issue")) {
    const full = await admitPerIssue(context, beat, limit);
    if (full && refuses(limit, full)) return full;
  }
  return null;
}

/** The policy a host decides with: the one it pinned, or the live one. */
async function runLimitsFor(
  context: RuntimeContext,
  pinned: { digest: string | null; workspaceRevision?: string | null },
) {
  const revision = pinned.digest
    ? await pinnedRevision(
        context,
        pinned.digest,
        pinned.workspaceRevision ?? undefined,
      )
    : await liveRevision(context);
  const policy = revision ? liveRunPolicy(revision.run_policy) : null;
  return {
    limits: policy?.run_limits ?? [],
    digest: revision?.source_digest ?? pinned.digest ?? "",
  };
}

/** Moves the run's live slots in a window forward; whether it had any. */
async function renew(
  context: RuntimeContext,
  windowId: string,
  runRef: string,
) {
  const lease = RUN_LEASE(runRef);
  const renewed: unknown[] = await context.manager.query(
    `WITH renewed AS (
       UPDATE nodrail.budget_reservations r
       SET expires_at = ${leaseEnd(ACTIVE_LEASE_SECONDS)},
           unknown_after = GREATEST(r.unknown_after, ${leaseEnd(ACTIVE_LEASE_SECONDS)})
       FROM nodrail.budget_leases l
       WHERE r.workspace_id = $1 AND r.window_id = $2 AND r.state = 'reserved'
         AND r.expires_at > clock_timestamp()
         AND l.workspace_id = r.workspace_id AND l.id = r.lease_id
         AND (l.call_key = $3 OR l.call_key LIKE $4)
       RETURNING r.id)
     SELECT id FROM renewed`,
    [context.workspaceId, windowId, lease.exact, lease.later],
  );
  return renewed.length > 0;
}

type Standing = { held: boolean; active: number };

/**
 * Where a window stands for this run: whether the run already holds a live
 * slot there (which then lives another lease), and how many other runs are
 * active. Slots whose lease ran out are released first, as the sweep would.
 * A run counts while it holds a slot, and so does a run the registry shows
 * active in the limit's scope that was never admitted under it: one already
 * working when the limit was published, so the limit holds from the first
 * call after it, not from each of those runs' next call. Of those, a run
 * already active only counts the ones that started before it, so the first
 * `max` of them go on.
 */
async function standing(
  context: RuntimeContext,
  input: { windowId: string; runRef: string; limit: RunLimit },
): Promise<Standing> {
  const { manager, workspaceId, environmentId } = context;
  const { windowId, runRef, limit } = input;
  await manager.query(
    `UPDATE nodrail.budget_reservations
     SET state = 'released', settled_by = 'runtime', settled_at = clock_timestamp()
     WHERE workspace_id = $1 AND window_id = $2 AND state = 'reserved'
       AND expires_at IS NOT NULL AND expires_at <= clock_timestamp()`,
    [workspaceId, windowId],
  );
  const held = await renew(context, windowId, runRef);
  const byProject = limit.across === "project";
  const [{ active }]: { active: number }[] = await manager.query(
    `WITH slots AS (
       SELECT split_part(l.call_key, ':', 2) AS run_ref
       FROM nodrail.budget_reservations r
       JOIN nodrail.budget_leases l
         ON l.workspace_id = r.workspace_id AND l.id = r.lease_id
       WHERE r.workspace_id = $1 AND r.window_id = $2 AND r.state = 'reserved'
         AND r.expires_at > clock_timestamp()
     ), live AS (
       -- Active in the registry, never admitted under this limit: working
       -- since before it. A run whose slot here ran out isn't one.
       SELECT s.run_ref, min(s.started_at) AS started_at
       FROM nodrail.active_sessions s
       WHERE s.workspace_id = $1 AND s.environment_id = $3
         AND s.ended_at IS NULL AND s.lease_expires_at > clock_timestamp()
         -- The window's runs: the environment's, or one project's (an
         -- installation enrolled for the whole environment has none).
         AND (NOT $6::boolean OR s.project_id IS NOT DISTINCT FROM $5::uuid)
         AND NOT EXISTS (
           SELECT 1 FROM nodrail.budget_reservations r
           JOIN nodrail.budget_leases l
             ON l.workspace_id = r.workspace_id AND l.id = r.lease_id
           WHERE r.workspace_id = $1 AND r.window_id = $2
             AND split_part(l.call_key, ':', 2) = s.run_ref)
       GROUP BY s.run_ref
     ), mine AS (
       SELECT started_at FROM live WHERE run_ref = $4
     )
     SELECT count(*)::int AS active FROM (
       SELECT run_ref FROM slots
       UNION
       SELECT run_ref FROM live
       WHERE NOT EXISTS (SELECT 1 FROM mine)
          OR started_at < (SELECT started_at FROM mine)
     ) runs
     WHERE run_ref <> $4`,
    [
      workspaceId,
      windowId,
      environmentId,
      runRef,
      context.enrollmentProjectId ?? null,
      byProject,
    ],
  );
  return { held, active };
}

/**
 * Takes back the run's own slot in this window, given back earlier (after
 * a gap or a SessionEnd, then a resume): a run keeps its one lease and its
 * one slot per limit however often it comes and goes. Whether it had one.
 */
async function rearm(
  context: RuntimeContext,
  input: { windowId: string; runRef: string; limit: RunLimit },
) {
  const lease = RUN_LEASE(input.runRef);
  const [slot]: { id: string }[] = await context.manager.query(
    `SELECT r.id FROM nodrail.budget_reservations r
     JOIN nodrail.budget_leases l
       ON l.workspace_id = r.workspace_id AND l.id = r.lease_id
     WHERE r.workspace_id = $1 AND r.window_id = $2 AND r.budget_key = $3
       AND r.expires_at IS NOT NULL AND r.state = 'released'
       AND r.settled_by = 'runtime'
       AND l.installation_id = $4 AND (l.call_key = $5 OR l.call_key LIKE $6)
     ORDER BY l.call_key LIMIT 1`,
    [
      context.workspaceId,
      input.windowId,
      input.limit.id,
      context.installationId,
      lease.exact,
      lease.later,
    ],
  );
  if (!slot) return false;
  await context.manager.query(
    `UPDATE nodrail.budget_reservations
     SET state = 'reserved', settled_by = NULL, settled_at = NULL,
         expires_at = ${leaseEnd(ACTIVE_LEASE_SECONDS)},
         unknown_after = GREATEST(unknown_after, ${leaseEnd(ACTIVE_LEASE_SECONDS)})
     WHERE workspace_id = $1 AND id = $2`,
    [context.workspaceId, slot.id],
  );
  return true;
}

/**
 * This installation's lease for the run with no slot in this limit yet:
 * `run:<ref>` the first time, `run:<ref>:<n>` only when its slot for this
 * limit is held in another window (the policy moved the limit between
 * project and environment): a lease holds one reservation per budget.
 */
async function leaseFor(
  context: RuntimeContext,
  runRef: string,
  limit: RunLimit,
  digest: string,
) {
  const { manager, workspaceId, installationId } = context;
  const lease = RUN_LEASE(runRef);
  const leases: { id: string; call_key: string; used: boolean }[] =
    await manager.query(
      `SELECT l.id, l.call_key, EXISTS (
         SELECT 1 FROM nodrail.budget_reservations r
         WHERE r.workspace_id = l.workspace_id AND r.lease_id = l.id
           AND r.budget_key = $5) AS used
       FROM nodrail.budget_leases l
       WHERE l.workspace_id = $1 AND l.installation_id = $2
         AND (l.call_key = $3 OR l.call_key LIKE $4)`,
      [workspaceId, installationId, lease.exact, lease.later, limit.id],
    );
  const free = leases.find((row) => !row.used);
  if (free) return free.id;
  const callKey = leases.length
    ? `${lease.exact}:${leases.length}`
    : lease.exact;
  const [created]: { id: string }[] = await manager.query(
    `INSERT INTO nodrail.budget_leases
       (workspace_id, installation_id, call_key, body_digest, policy_digest, agent_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (workspace_id, installation_id, call_key) DO NOTHING
     RETURNING id`,
    [
      workspaceId,
      installationId,
      callKey,
      fingerprint({ run: runRef }),
      digest,
      context.agentId,
    ],
  );
  // Another call of this installation made it a moment ago: try again.
  if (!created) throw new AppError("BUSY");
  return created.id;
}

async function reserveSlot(
  context: RuntimeContext,
  input: { windowId: string; leaseId: string; limit: RunLimit },
) {
  await context.manager.query(
    `INSERT INTO nodrail.budget_reservations
       (workspace_id, environment_id, lease_id, window_id, budget_key, source,
        unit, amount, unknown_after, expires_at)
     VALUES ($1, $2, $3, $4, $5, 'admission', 'runs', 1,
             ${leaseEnd(ACTIVE_LEASE_SECONDS)}, ${leaseEnd(ACTIVE_LEASE_SECONDS)})`,
    [
      context.workspaceId,
      context.environmentId,
      input.leaseId,
      input.windowId,
      input.limit.id,
    ],
  );
}

/**
 * Admits a run under every run limit of the host's policy, or names the
 * first one that is full. A run that holds a slot keeps it; a new one takes
 * a slot only when every limit has room, so a refused run holds none.
 * A full limit with `mode: warn` lets it in without a slot, and is named
 * as a warning. Limits per issue come first: they reserve nothing. Windows
 * are locked in id order and never waited on for long: a busy one fails
 * this check, and the hook denies with a reason the agent can retry.
 */
export async function admitRun(
  context: RuntimeContext,
  beat: Beat,
  pinned: { digest: string | null; workspaceRevision?: string | null },
): Promise<Admission> {
  const admitted: Admission = { refused: null, warned: null };
  if (beat.event === "SessionEnd") return admitted;
  const { limits, digest } = await runLimitsFor(context, pinned);
  if (!limits.length) return admitted;
  await context.manager.query("SET LOCAL lock_timeout = '250ms'");
  const runRef = runRefOf(beat.run);
  const sorted = [...limits].sort((a, b) => (a.id < b.id ? -1 : 1));
  const warned: RunLimitRefusal[] = [];
  /** Whether a full limit refuses the run; one that warns is noted. */
  const refuses = (limit: RunLimit, full: RunLimitRefusal) => {
    if (limit.mode !== "warn") return true;
    warned.push(full);
    return false;
  };
  const groupedBlock = groupedRefusal(
    sorted,
    warned,
    beat.event === "PreToolUse" && beat.dispatch === true,
  );
  if (groupedBlock) return { refused: groupedBlock, warned: null };
  const issueBlocked = await issueRefusal(context, beat, sorted, refuses);
  if (issueBlocked) return { refused: issueBlocked, warned: null };
  const open: { limit: RunLimit; windowId: string }[] = [];
  for (const limit of sorted.filter(
    (item) => item.across !== "issue" && !item.group_by,
  )) {
    // A run that holds its slot renews it without locking the window, so
    // the calls of runs already admitted never queue behind each other.
    const known = await knownWindow(context, limit);
    if (known && (await renew(context, known, runRef))) continue;
    const windowId = await lockWindow(context, limit);
    const { held, active } = await standing(context, {
      windowId,
      runRef,
      limit,
    });
    if (held) continue;
    if (active < limit.max) open.push({ limit, windowId });
    else {
      const full = {
        id: limit.id,
        max: limit.max,
        active,
        across: limit.across,
      };
      if (refuses(limit, full)) return { refused: full, warned: null };
    }
  }
  for (const { limit, windowId } of open)
    if (!(await rearm(context, { windowId, runRef, limit })))
      await reserveSlot(context, {
        windowId,
        limit,
        leaseId: await leaseFor(context, runRef, limit, digest),
      });
  return { refused: null, warned: warned[0] ?? null };
}

/** Whether the host's policy (pinned, or live) has run limits. */
export async function limitsRuns(
  context: RuntimeContext,
  pinned: { digest: string | null; workspaceRevision?: string | null },
) {
  return (await runLimitsFor(context, pinned)).limits.length > 0;
}
