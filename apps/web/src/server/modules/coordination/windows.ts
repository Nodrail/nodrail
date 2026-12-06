import "server-only";
import { limitKey, type RunLimit } from "@nodrail/sdk";
import { AppError, type RuntimeContext } from "@/server/db/context";
import { scopeKeyOf } from "./refs";

// A run limit's window: the budget window its slots are reserved in, and
// that admissions queue on (`active-runs:<project id | environment>`, or
// per key value `active-runs:key:<name>=<value>`).

const windowKey = (limit: RunLimit, context: RuntimeContext, pair?: string) =>
  limitKey(limit) !== null
    ? `active-runs:key:${pair}`
    : `active-runs:${limit.across === "project" ? scopeKeyOf(context) : "environment"}`;

/** Creates the limit's window if new and locks it until the call commits. */
export async function lockWindow(
  context: RuntimeContext,
  limit: RunLimit,
  pair?: string,
) {
  const { manager, workspaceId, environmentId } = context;
  const key = windowKey(limit, context, pair);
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
export async function knownWindow(context: RuntimeContext, limit: RunLimit) {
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
