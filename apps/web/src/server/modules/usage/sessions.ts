import "server-only";
import { createHash } from "node:crypto";
import type { EntityManager } from "typeorm";
import type { RuntimeContext } from "@/server/db/context";

/**
 * Which session worked in which run, by their hashes: what joins a
 * session's measured usage to a run. Noting it also gives the session's
 * usage that arrived first its run.
 */

export type SessionPlace = {
  manager: EntityManager;
  workspaceId: string;
  environmentId: string;
  installationId: string | null;
  userId: string | null;
  projectId: string | null;
  /** The connected run, when there is one. */
  runId: string | null;
};

/** A run key's hash as reports name it, as `runs.key_ref` holds it. */
export const runRefOf = (key: string) =>
  createHash("sha256").update(key).digest("hex").slice(0, 32);

/** The person an installation acts for: its enrolled owner, while a member. */
export async function installationPerson(
  context: Pick<RuntimeContext, "manager" | "workspaceId" | "installationId">,
): Promise<string | null> {
  const [row]: { user_id: string | null }[] = await context.manager.query(
    `SELECT m.user_id FROM nodrail.installations i
     JOIN nodrail.workspace_memberships m
       ON m.workspace_id = i.workspace_id AND m.user_id = i.enrollment_owner_id
     WHERE i.workspace_id = $1 AND i.id = $2 AND m.status = 'active'`,
    [context.workspaceId, context.installationId],
  );
  return row?.user_id ?? null;
}

/**
 * Notes that the session worked in the run, on the issue it names when it
 * names one, refreshing it at most every half minute so a busy session
 * doesn't rewrite its row on every call, but at once when its run or issue
 * changed; and gives the session's usage still without a run this one.
 */
export async function noteSessionRef(
  where: SessionPlace,
  {
    runRef,
    session,
    issue = null,
  }: { runRef: string; session: string; issue?: string | null },
) {
  await where.manager.query(
    `INSERT INTO nodrail.run_sessions AS s
       (workspace_id, environment_id, installation_id, user_id, project_id,
        run_ref, run_id, session_ref, issue_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT ON CONSTRAINT run_sessions_once DO UPDATE
     SET last_seen_at = clock_timestamp(),
         run_id = coalesce(EXCLUDED.run_id, s.run_id),
         issue_key = coalesce(EXCLUDED.issue_key, s.issue_key)
     WHERE s.last_seen_at < clock_timestamp() - interval '30 seconds'
        OR (EXCLUDED.run_id IS NOT NULL AND s.run_id IS DISTINCT FROM EXCLUDED.run_id)
        OR (EXCLUDED.issue_key IS NOT NULL
            AND s.issue_key IS DISTINCT FROM EXCLUDED.issue_key)`,
    [
      where.workspaceId,
      where.environmentId,
      where.installationId,
      where.userId,
      where.projectId,
      runRef,
      where.runId,
      session,
      issue,
    ],
  );
  await where.manager.query(
    `UPDATE nodrail.usage_points SET run_ref = $4
     WHERE workspace_id = $1 AND environment_id = $2 AND session_ref = $3
       AND run_ref IS NULL`,
    [where.workspaceId, where.environmentId, session, runRef],
  );
}

/**
 * The connected access check's note: the run's raw key (hashed here, never
 * kept) and the session's hash, for this installation's run.
 */
export async function noteSession(
  context: RuntimeContext,
  {
    run,
    session,
    issue = null,
  }: { run: string; session: string; issue?: string | null },
) {
  const [found]: { id: string }[] = await context.manager.query(
    `SELECT id FROM nodrail.runs
     WHERE workspace_id = $1 AND environment_id = $2 AND installation_id = $3
       AND key = $4`,
    [context.workspaceId, context.environmentId, context.installationId, run],
  );
  await noteSessionRef(
    {
      manager: context.manager,
      workspaceId: context.workspaceId,
      environmentId: context.environmentId,
      installationId: context.installationId,
      userId: await installationPerson(context),
      projectId: context.enrollmentProjectId ?? null,
      runId: found?.id ?? null,
    },
    { runRef: runRefOf(run), session, issue },
  );
}
