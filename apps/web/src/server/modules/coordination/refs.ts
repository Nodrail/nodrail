import "server-only";
import { createHash } from "node:crypto";
import type { RuntimeContext } from "@/server/db/context";

/** A run key's digest, as every table here stores it: 32 hex characters. */
export const runRefOf = (key: string) =>
  createHash("sha256").update(key, "utf8").digest("hex").slice(0, 32);

/** The same digest in SQL, for a run's stored key. */
export const RUN_REF_SQL = (column: string) =>
  `substr(encode(sha256(convert_to(${column}, 'UTF8')), 'hex'), 1, 32)`;

const HOST = /^[a-z][a-z0-9-]{0,39}$/;

/** The host a call key names (`<host>:<digest>`), or Claude Code. */
export function hostOf(call: string | undefined) {
  const host = call?.split(":", 1)[0];
  return host && HOST.test(host) ? host : "claude-code";
}

/** The connected run with this key on this installation, if there is one. */
export async function connectedRun(context: RuntimeContext, key: string) {
  const [row]: { id: string }[] = await context.manager.query(
    `SELECT id FROM nodrail.runs
     WHERE workspace_id = $1 AND environment_id = $2 AND installation_id = $3
       AND key = $4`,
    [context.workspaceId, context.environmentId, context.installationId, key],
  );
  return row?.id ?? null;
}

/** Where a run limit or path lock counts: the enrolled project, or the environment. */
export const scopeKeyOf = (context: RuntimeContext) =>
  context.enrollmentProjectId ?? "environment";

/** The lease keys that hold a run's slots: `run:<ref>`, then `run:<ref>:<n>`. */
export const RUN_LEASE = (ref: string) => ({
  exact: `run:${ref}`,
  later: `run:${ref}:%`,
});

/** The lease expiry SQL: now plus the active lease. */
export const leaseEnd = (seconds: number) =>
  `clock_timestamp() + make_interval(secs => ${seconds})`;
