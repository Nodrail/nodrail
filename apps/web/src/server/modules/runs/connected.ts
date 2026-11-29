import "server-only";
import type { RuntimeContext } from "@/server/db/context";

/** This installation's run by its key, if it recorded one. */
export async function connectedRun(context: RuntimeContext, key: string) {
  const [row]: { id: string }[] = await context.manager.query(
    `SELECT id FROM nodrail.runs
     WHERE workspace_id = $1 AND environment_id = $2 AND installation_id = $3
       AND key = $4`,
    [context.workspaceId, context.environmentId, context.installationId, key],
  );
  return row?.id ?? null;
}
