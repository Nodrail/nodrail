import "server-only";
import { createHash } from "node:crypto";
import {
  keysFromBranch,
  matchesPattern,
  sourceKind,
  type KeyDeclaration,
} from "@nodrail/sdk";
import { liveRunPolicy } from "@/server/modules/runs/history";
import { EvidenceError } from "./errors";
import type { ActionsClaims } from "./oidc";
import type { Scope } from "./token-verifiers";

/**
 * Evidence about one value of a declared key. The value is kept and looked
 * up only as a digest of the workspace, the project, the key and the value,
 * so one project's approval for an issue never answers for another's, and
 * digests can't be matched across workspaces.
 */
export const keyValueDigest = (subject: {
  workspaceId: string;
  projectId: string;
  key: string;
  value: string;
}) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        subject.workspaceId,
        subject.projectId,
        subject.key,
        subject.value,
      ]),
      "utf8",
    )
    .digest("hex");

/** A project's published revision, whose policy declares the key. */
type Published = {
  environmentId: string;
  projectId: string;
  revision: string;
};

/** The key as that revision's published policy declares it. */
async function declaredKey(
  { manager, workspaceId }: Scope,
  { environmentId, projectId, revision }: Published,
  key: string,
): Promise<KeyDeclaration | undefined> {
  const [version]: { run_policy: unknown }[] = await manager.query(
    `SELECT pv.run_policy FROM nodrail.policy_versions pv
     WHERE pv.workspace_id = $1 AND pv.environment_id = $2
       AND pv.managed_project_id = $3
       AND (pv.managed_revision = $4 OR EXISTS (
         SELECT 1 FROM nodrail.policy_workspace_locks l
         WHERE l.workspace_id = pv.workspace_id
           AND l.environment_id = pv.environment_id
           AND l.policy_version_id = pv.id AND l.workspace_revision = $4))
     ORDER BY pv.revision DESC LIMIT 1`,
    [workspaceId, environmentId, projectId, revision],
  );
  const keys = liveRunPolicy(version?.run_policy)?.keys ?? {};
  return Object.hasOwn(keys, key) ? keys[key] : undefined;
}

const BRANCH = "refs/heads/";

/**
 * Refuses a value the key's declaration doesn't allow. A key with a
 * `branch:` source must be the one GitHub's signed `ref` gives by that same
 * expression, so a job on one issue's branch can't speak for another's. Any
 * other value is the job's word, held to the key's pattern: the verifier is
 * what vouches for it.
 */
export async function checkKeyValue(
  scope: Scope,
  published: Published,
  { key, value }: { key: string; value: string },
  claims: Pick<ActionsClaims, "ref">,
) {
  const declared = await declaredKey(scope, published, key);
  const said = () => {
    if (!declared) return null;
    if (!declared.from.some((source) => sourceKind(source) === "branch"))
      return matchesPattern(value, declared.pattern) ? value : null;
    if (!claims.ref.startsWith(BRANCH)) return null;
    const branch = claims.ref.slice(BRANCH.length);
    return keysFromBranch({ [key]: declared }, branch, { all: true })[key];
  };
  if (said() !== value) throw new EvidenceError("key-mismatch");
}
