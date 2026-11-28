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
import { RUN_LEASE, leaseEnd, runRefOf, scopeKeyOf } from "./refs";

// Admission for `max_active_runs`: one slot per run in each run limit's
// window (`active-runs:<project id | environment>`), held as a budget
// reservation on a lease keyed `run:<run_ref>`. A slot counts while it is
// reserved and its lease hasn't expired; heartbeats move the lease forward,
// and a slot whose lease ran out is released before anyone is counted.

/** What the access check answers when a run limit is full. */
export type RunLimitRefusal = {
  id: string;
  max: number;
  active: number;
  across: RunLimit["across"];
};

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

const windowKey = (limit: RunLimit, context: RuntimeContext) =>
  `active-runs:${limit.across === "project" ? scopeKeyOf(context) : "environment"}`;

/** Creates the limit's window if new and locks it until the call commits. */
async function lockWindow(context: RuntimeContext, limit: RunLimit) {
  const { manager, workspaceId, environmentId } = context;
  const key = windowKey(limit, context);
  await manager.query(
    `INSERT INTO nodrail.budget_windows
       (workspace_id, environment_id, budget_key, window_key, per, across, unit)
     VALUES ($1, $2, $3, $4, 'run', 'environment', 'runs')
     ON CONFLICT (workspace_id, environment_id, budget_key, window_key) DO NOTHING`,
    [workspaceId, environmentId, limit.id, key],
  );
  // An UPDATE answers with its count too: read what it returns as a query.
  const [locked]: { id: string }[] = await manager.query(
    `WITH touched AS (
       UPDATE nodrail.budget_windows SET touched_at = clock_timestamp()
       WHERE workspace_id = $1 AND environment_id = $2
         AND budget_key = $3 AND window_key = $4
       RETURNING id)
     SELECT id FROM touched`,
    [workspaceId, environmentId, limit.id, key],
  );
  if (!locked) throw new AppError("BUSY");
  return locked.id;
}

/** The limit's window, when one was made, read without locking it. */
async function knownWindow(context: RuntimeContext, limit: RunLimit) {
  const [row]: { id: string }[] = await context.manager.query(
    `SELECT id FROM nodrail.budget_windows
     WHERE workspace_id = $1 AND environment_id = $2
       AND budget_key = $3 AND window_key = $4`,
    [
      context.workspaceId,
      context.environmentId,
      limit.id,
      windowKey(limit, context),
    ],
  );
  return row?.id ?? null;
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
 * slot there (which then lives another lease), and how many runs do.
 * Slots whose lease ran out are released first, as the sweep would.
 */
async function standing(
  context: RuntimeContext,
  windowId: string,
  runRef: string,
): Promise<Standing> {
  const { manager, workspaceId } = context;
  await manager.query(
    `UPDATE nodrail.budget_reservations
     SET state = 'released', settled_by = 'runtime', settled_at = clock_timestamp()
     WHERE workspace_id = $1 AND window_id = $2 AND state = 'reserved'
       AND expires_at IS NOT NULL AND expires_at <= clock_timestamp()`,
    [workspaceId, windowId],
  );
  const held = await renew(context, windowId, runRef);
  const [{ active }]: { active: number }[] = await manager.query(
    `SELECT count(DISTINCT split_part(l.call_key, ':', 2))::int AS active
     FROM nodrail.budget_reservations r
     JOIN nodrail.budget_leases l
       ON l.workspace_id = r.workspace_id AND l.id = r.lease_id
     WHERE r.workspace_id = $1 AND r.window_id = $2 AND r.state = 'reserved'
       AND r.expires_at > clock_timestamp()`,
    [workspaceId, windowId],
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
 * Windows are locked in id order and never waited on for long: a busy one
 * fails this check, and the hook denies with a reason the agent can retry.
 */
export async function admitRun(
  context: RuntimeContext,
  beat: Beat,
  pinned: { digest: string | null; workspaceRevision?: string | null },
): Promise<RunLimitRefusal | null> {
  if (beat.event === "SessionEnd") return null;
  const { limits, digest } = await runLimitsFor(context, pinned);
  if (!limits.length) return null;
  await context.manager.query("SET LOCAL lock_timeout = '250ms'");
  const runRef = runRefOf(beat.run);
  const sorted = [...limits].sort((a, b) => (a.id < b.id ? -1 : 1));
  const open: { limit: RunLimit; windowId: string }[] = [];
  for (const limit of sorted) {
    // A run that holds its slot renews it without locking the window, so
    // the calls of runs already admitted never queue behind each other.
    const known = await knownWindow(context, limit);
    if (known && (await renew(context, known, runRef))) continue;
    const windowId = await lockWindow(context, limit);
    const { held, active } = await standing(context, windowId, runRef);
    if (held) continue;
    if (active >= limit.max)
      return { id: limit.id, max: limit.max, active, across: limit.across };
    open.push({ limit, windowId });
  }
  for (const { limit, windowId } of open)
    if (!(await rearm(context, { windowId, runRef, limit })))
      await reserveSlot(context, {
        windowId,
        limit,
        leaseId: await leaseFor(context, runRef, limit, digest),
      });
  return null;
}

/** Whether the host's policy (pinned, or live) has run limits. */
export async function limitsRuns(
  context: RuntimeContext,
  pinned: { digest: string | null; workspaceRevision?: string | null },
) {
  return (await runLimitsFor(context, pinned)).limits.length > 0;
}
