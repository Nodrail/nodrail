import "server-only";
import {
  ACTIVE_LEASE_SECONDS,
  touchesBody,
  type PathLockStateDto,
  type TouchesReplyDto,
} from "@/contracts/v1/coordination";
import { parseInput, type RuntimeContext } from "@/server/db/context";
import { touch } from "@/server/modules/runtime/touch";
import {
  connectedRun,
  leaseEnd,
  lockScopeOf,
  runRefOf,
  shownRun,
} from "./refs";

/**
 * What a file-changing call touches: each path's digest is counted for the
 * run, with its repository's, so two active runs heading for the same files
 * of one repository show as a conflict,
 * and each `exclusive_paths` lock the hook matched is taken, or named as
 * held by another active run. A lock whose time is up is free, and taken
 * over in the same statement; the run holding it renews it. A change a
 * held lock denies never runs: it counts no touch and keeps no lock.
 */
export async function recordTouches(
  context: RuntimeContext,
  rawBody: unknown,
): Promise<TouchesReplyDto> {
  const body = parseInput(touchesBody, rawBody);
  const runRef = runRefOf(body.run);
  const runId = await connectedRun(context, body.run);
  // A contended row is retried as a fresh call; the hook never waits long.
  await context.manager.query("SET LOCAL lock_timeout = '250ms'");
  const locks: PathLockStateDto[] = [];
  for (const id of [...new Set(body.locks)].sort())
    locks.push(
      await takeLock(context, {
        id,
        runRef,
        runId,
        session: body.session,
        scope: lockScopeOf(context, body.repository),
      }),
    );
  // A lock another run holds denies the change, so it never runs: it
  // counts no touch, and the locks it took for it are given back.
  if (locks.some((lock) => lock.state === "held")) {
    await freeLocks(context, {
      runRef,
      repository: body.repository,
      ids: locks.filter((lock) => lock.fresh).map((lock) => lock.id),
    });
    await touch(context);
    return {
      locks: locks.map((lock) =>
        lock.fresh
          ? { id: lock.id, state: lock.state, holder_run: null }
          : lock,
      ),
    };
  }
  const paths = [...new Set(body.paths)].sort();
  if (paths.length)
    await context.manager.query(
      `INSERT INTO nodrail.run_touches AS t
         (workspace_id, environment_id, project_id, run_ref, run_id,
          path_digest, repository)
       SELECT $1, $2, $3, $4, $5, path, $7 FROM unnest($6::text[]) AS path
       ON CONFLICT (workspace_id, environment_id, run_ref, path_digest)
       DO UPDATE SET last_at = clock_timestamp(), touches = t.touches + 1,
                     run_id = COALESCE(EXCLUDED.run_id, t.run_id),
                     repository = EXCLUDED.repository`,
      [
        context.workspaceId,
        context.environmentId,
        context.enrollmentProjectId ?? null,
        runRef,
        runId,
        paths,
        body.repository,
      ],
    );
  await touch(context);
  return { locks };
}

async function takeLock(
  context: RuntimeContext,
  lock: {
    id: string;
    runRef: string;
    runId: string | null;
    session: string;
    scope: string;
  },
): Promise<PathLockStateDto> {
  const { manager, workspaceId, environmentId } = context;
  const { scope } = lock;
  const taken: { fresh: boolean }[] = await manager.query(
    `INSERT INTO nodrail.path_locks AS p
       (workspace_id, environment_id, scope_key, lock_key, run_ref, run_id,
        session_ref, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, ${leaseEnd(ACTIVE_LEASE_SECONDS)})
     ON CONFLICT (workspace_id, environment_id, scope_key, lock_key) DO UPDATE SET
       acquired_at = CASE WHEN p.run_ref = EXCLUDED.run_ref
                          THEN p.acquired_at ELSE clock_timestamp() END,
       run_id = CASE WHEN p.run_ref = EXCLUDED.run_ref
                     THEN COALESCE(EXCLUDED.run_id, p.run_id) ELSE EXCLUDED.run_id END,
       run_ref = EXCLUDED.run_ref,
       session_ref = EXCLUDED.session_ref,
       expires_at = EXCLUDED.expires_at
     WHERE p.expires_at < clock_timestamp() OR p.run_ref = EXCLUDED.run_ref
     RETURNING p.id, p.acquired_at >= statement_timestamp() AS fresh`,
    [
      workspaceId,
      environmentId,
      scope,
      lock.id,
      lock.runRef,
      lock.runId,
      lock.session,
    ],
  );
  if (taken.length)
    return {
      id: lock.id,
      state: "granted",
      holder_run: null,
      // Taken by this call, not held by the run already: the hook gives it
      // back if the call never runs.
      ...(taken[0]?.fresh ? { fresh: true } : {}),
    };
  const [holder]: { key: string | null; run_ref: string }[] =
    await manager.query(
      `SELECT r.key, p.run_ref
     FROM nodrail.path_locks p
     LEFT JOIN nodrail.runs r ON r.workspace_id = p.workspace_id AND r.id = p.run_id
     WHERE p.workspace_id = $1 AND p.environment_id = $2
       AND p.scope_key = $3 AND p.lock_key = $4`,
      [workspaceId, environmentId, scope, lock.id],
    );
  return {
    id: lock.id,
    state: "held",
    holder_run: holder ? shownRun(holder.key, holder.run_ref) : null,
  };
}

/**
 * A call that told its touches never changed its paths (it failed, or the
 * host refused it): each path's count for the run goes back down, and the
 * locks it took for them are freed. A run holds a lock, and counts a touch,
 * only for a change it made or is about to make. The hook names only the
 * locks that call took, never ones the run held already.
 */
export async function releaseTouches(
  context: RuntimeContext,
  rawBody: unknown,
): Promise<{ released: true }> {
  const body = parseInput(touchesBody, rawBody);
  const runRef = runRefOf(body.run);
  const { manager, workspaceId, environmentId } = context;
  await manager.query("SET LOCAL lock_timeout = '250ms'");
  const paths = [...new Set(body.paths)];
  if (paths.length) {
    await manager.query(
      `DELETE FROM nodrail.run_touches
       WHERE workspace_id = $1 AND environment_id = $2 AND run_ref = $3
         AND path_digest = ANY($4::text[]) AND touches <= 1`,
      [workspaceId, environmentId, runRef, paths],
    );
    await manager.query(
      `UPDATE nodrail.run_touches SET touches = touches - 1
       WHERE workspace_id = $1 AND environment_id = $2 AND run_ref = $3
         AND path_digest = ANY($4::text[])`,
      [workspaceId, environmentId, runRef, paths],
    );
  }
  await freeLocks(context, {
    runRef,
    repository: body.repository,
    ids: [...new Set(body.locks)],
  });
  return { released: true };
}

/** Frees the named locks a run holds in a repository's scope. */
async function freeLocks(
  context: RuntimeContext,
  input: { runRef: string; repository: string; ids: string[] },
) {
  if (!input.ids.length) return;
  await context.manager.query(
    `DELETE FROM nodrail.path_locks
     WHERE workspace_id = $1 AND environment_id = $2 AND scope_key = $3
       AND run_ref = $4 AND lock_key = ANY($5::text[])`,
    [
      context.workspaceId,
      context.environmentId,
      lockScopeOf(context, input.repository),
      input.runRef,
      input.ids,
    ],
  );
}
