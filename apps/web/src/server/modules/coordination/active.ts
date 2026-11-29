import "server-only";
import { z } from "zod";
import {
  activeRunsQuery,
  mergeOrder,
  type ActiveRunDto,
  type ActiveRunsDto,
  type RunActivityDto,
  type RunConflictDto,
} from "@/contracts/v1/coordination";
import {
  parseInput,
  parseRows,
  requireCapability,
  type WorkspaceContext,
} from "@/server/db/context";
import { findEnvironment } from "@/server/modules/workspaces";
import { IDLE_SQL } from "./idle";
import { RUN_REF_SQL, shownRun } from "./refs";

/** Most active runs one read returns, the most recently seen first. */
const MAX_RUNS = 200;

/** A session that is live now: not ended, its lease not run out. */
const LIVE = `s.ended_at IS NULL AND s.lease_expires_at > clock_timestamp()`;

/**
 * Idle: every live session has gone without a tool call past its
 * environment's threshold, spending nothing. Decided here, from the clock
 * (idle.ts), so a session that went quiet reads idle without waiting for
 * a heartbeat it will never send, or for the sweep.
 */
const IDLE = `bool_and(${IDLE_SQL("s")})`;

const activeRow = z.object({
  run_ref: z.string(),
  run_id: z.string().nullable(),
  run_key: z.string().nullable(),
  project_id: z.string().nullable(),
  project: z.string().nullable(),
  person: z.string().nullable(),
  sessions: z.number(),
  started_at: z.date(),
  last_call_at: z.date().nullable(),
  lease_expires_at: z.date(),
  idle: z.boolean(),
});
type ActiveRow = z.infer<typeof activeRow>;

const conflictRow = z.object({
  a: z.string(),
  b: z.string(),
  paths: z.number(),
});

const activityOf = (row: ActiveRow): RunActivityDto => ({
  sessions: row.sessions,
  lastCallAt: row.last_call_at?.toISOString() ?? null,
  idle: row.idle,
  leaseExpiresAt: row.lease_expires_at.toISOString(),
});

type Scope = { context: WorkspaceContext; environmentId: string };

/** Each run with a live session, the most recently seen first. */
async function activeRows(
  { context, environmentId }: Scope,
  project: string | null,
) {
  return parseRows(
    activeRow,
    await context.manager.query(
      `SELECT s.run_ref,
              (array_agg(s.run_id ORDER BY s.last_seen_at DESC)
                 FILTER (WHERE s.run_id IS NOT NULL))[1]::text AS run_id,
              (array_agg(r.key ORDER BY s.last_seen_at DESC)
                 FILTER (WHERE r.key IS NOT NULL))[1] AS run_key,
              (array_agg(s.project_id ORDER BY s.last_seen_at DESC))[1]::text AS project_id,
              (array_agg(ir.project ORDER BY s.last_seen_at DESC)
                 FILTER (WHERE ir.project IS NOT NULL))[1] AS project,
              (array_agg(u.display_name ORDER BY s.last_seen_at DESC)
                 FILTER (WHERE u.display_name IS NOT NULL))[1] AS person,
              count(*)::int AS sessions,
              min(s.started_at) AS started_at,
              max(s.last_call_at) AS last_call_at,
              max(s.lease_expires_at) AS lease_expires_at,
              ${IDLE} AS idle
       FROM nodrail.active_sessions s
       LEFT JOIN nodrail.runs r ON r.workspace_id = s.workspace_id AND r.id = s.run_id
       LEFT JOIN nodrail.intended_revisions ir
         ON ir.workspace_id = s.workspace_id AND ir.environment_id = s.environment_id
        AND ir.project_id = s.project_id
       LEFT JOIN nodrail.users u ON u.id = s.user_id
       WHERE s.workspace_id = $1 AND s.environment_id = $2
         AND ($3::uuid IS NULL OR s.project_id = $3) AND ${LIVE}
       GROUP BY s.run_ref
       ORDER BY max(s.last_seen_at) DESC
       LIMIT ${MAX_RUNS}`,
      [context.workspaceId, environmentId, project],
    ),
  );
}

/**
 * Touches `a` and `b` (of run_touches) are of the same path, by digest, in
 * the same repository: the same enrolled project, or the same repository
 * digest (which the hook sends with every touch, so an installation
 * enrolled for the whole environment is told apart by it). A README.md in
 * another repository is another file. Touches kept before the repository
 * was would only match each other's, in the same project or none.
 */
export const SAME_PATH = `b.workspace_id = a.workspace_id AND b.environment_id = a.environment_id
  AND b.path_digest = a.path_digest
  AND (b.project_id = a.project_id OR b.repository = a.repository
    OR (a.repository IS NULL AND b.repository IS NULL
        AND b.project_id IS NOT DISTINCT FROM a.project_id))`;

/** Each pair of these runs that touched a path both did (SAME_PATH). */
async function overlapping({ context, environmentId }: Scope, refs: string[]) {
  if (!refs.length) return [];
  return parseRows(
    conflictRow,
    await context.manager.query(
      `SELECT a.run_ref AS a, b.run_ref AS b, count(*)::int AS paths
       FROM nodrail.run_touches a
       JOIN nodrail.run_touches b ON ${SAME_PATH} AND b.run_ref > a.run_ref
       WHERE a.workspace_id = $1 AND a.environment_id = $2
         AND a.run_ref = ANY($3::text[]) AND b.run_ref = ANY($3::text[])
       GROUP BY a.run_ref, b.run_ref
       ORDER BY count(*) DESC, a.run_ref, b.run_ref`,
      [context.workspaceId, environmentId, refs],
    ),
  );
}

/**
 * The runs active in an environment now (optionally one project's), each
 * with its sessions and whether it is idle; which pairs touched the same
 * paths (counted by digest, so no path is ever known here); and the order
 * to merge them in: fewest overlaps first, then the oldest.
 */
export async function listActiveRuns(
  context: WorkspaceContext,
  environmentSlug: string,
  rawQuery: unknown = {},
): Promise<ActiveRunsDto> {
  requireCapability(context, "workspace:read");
  const query = parseInput(activeRunsQuery, rawQuery);
  const environment = await findEnvironment(context, environmentSlug);
  const scope = { context, environmentId: environment.id };
  const rows = await activeRows(scope, query.project ?? null);
  const pairs = await overlapping(
    scope,
    rows.map((row) => row.run_ref),
  );
  const name = new Map(
    rows.map((row) => [row.run_ref, shownRun(row.run_key, row.run_ref)]),
  );
  const overlaps = new Map<string, number>();
  for (const { a, b } of pairs) {
    overlaps.set(a, (overlaps.get(a) ?? 0) + 1);
    overlaps.set(b, (overlaps.get(b) ?? 0) + 1);
  }
  const runs: ActiveRunDto[] = rows.map((row) => ({
    run: name.get(row.run_ref)!,
    runId: row.run_id,
    project: row.project ?? row.project_id,
    person: row.person,
    activity: activityOf(row),
    overlaps: overlaps.get(row.run_ref) ?? 0,
  }));
  const conflicts: RunConflictDto[] = pairs.map(({ a, b, paths }) => ({
    runs: [name.get(a)!, name.get(b)!],
    paths,
  }));
  const order = rows.map((row) => ({
    run: name.get(row.run_ref)!,
    overlaps: overlaps.get(row.run_ref) ?? 0,
    startedAt: row.started_at.toISOString(),
  }));
  return { runs, conflicts, mergeOrder: mergeOrder(order) };
}

const countRow = z.object({
  total: z.number(),
  idle: z.number(),
  idle_refs: z.array(z.string()),
});

/**
 * How many runs are active in the environment now and how many of them are
 * idle, all of them (listActiveRuns shows at most MAX_RUNS), by the same
 * predicates; and which of `refs` (run key digests) are idle now.
 */
export async function countActiveRuns(
  context: WorkspaceContext,
  environmentId: string,
  refs: string[] = [],
) {
  const [row] = parseRows(
    countRow,
    await context.manager.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE a.idle)::int AS idle,
              COALESCE(array_agg(a.run_ref)
                FILTER (WHERE a.idle AND a.run_ref = ANY($3::text[])),
                '{}') AS idle_refs
       FROM (
         SELECT s.run_ref, ${IDLE} AS idle
         FROM nodrail.active_sessions s
         WHERE s.workspace_id = $1 AND s.environment_id = $2 AND ${LIVE}
         GROUP BY s.run_ref
       ) a`,
      [context.workspaceId, environmentId, refs],
    ),
  );
  return {
    total: row!.total,
    idle: row!.idle,
    idleRefs: new Set(row!.idle_refs),
  };
}

/**
 * A connected run's live activity, for run summaries: null when no
 * session works in it now. Runs are named by key on one installation, so
 * sessions are matched by the key's digest in the run's environment.
 */
export const RUN_ACTIVITY_SQL = (run: string) => `(
  SELECT CASE WHEN count(*) = 0 THEN NULL ELSE json_build_object(
    'sessions', count(*),
    'lastCallAt', max(s.last_call_at),
    'idle', ${IDLE},
    'leaseExpiresAt', max(s.lease_expires_at)) END
  FROM nodrail.active_sessions s
  WHERE s.workspace_id = ${run}.workspace_id AND s.environment_id = ${run}.environment_id
    AND s.run_ref = ${RUN_REF_SQL(`${run}.key`)}
    AND ${LIVE})`;

/** The JSON RUN_ACTIVITY_SQL builds, as a run summary carries it. */
export const runActivityJson = z
  .object({
    sessions: z.number(),
    lastCallAt: z.string().nullable(),
    idle: z.boolean(),
    leaseExpiresAt: z.string(),
  })
  .nullable()
  .transform(
    (value): RunActivityDto | null =>
      value && {
        ...value,
        lastCallAt:
          value.lastCallAt && new Date(value.lastCallAt).toISOString(),
        leaseExpiresAt: new Date(value.leaseExpiresAt).toISOString(),
      },
  );
