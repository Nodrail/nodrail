import "server-only";
import type { EntityManager } from "typeorm";
import { requireCapability, type WorkspaceContext } from "@/server/db/context";
import { liveRunPolicy } from "@/server/modules/runs/history";
import { liveRevision } from "@/server/modules/runtime/policy-revision";
import { findEnvironment } from "@/server/modules/workspaces";

type Scope = {
  manager: EntityManager;
  workspaceId: string;
  environmentId: string;
};

/** Each transaction's reads of an environment's shared names, read once. */
const read = new WeakMap<EntityManager, Map<string, Promise<string[]>>>();

/**
 * The names of the keys the environment's live policy declares
 * `share: cloud`, in the order it declares them: the only keys whose
 * values may reach the control plane.
 */
export function sharedNamesIn(scope: Scope): Promise<string[]> {
  let reads = read.get(scope.manager);
  if (!reads) {
    reads = new Map();
    read.set(scope.manager, reads);
  }
  const at = `${scope.workspaceId}/${scope.environmentId}`;
  let names = reads.get(at);
  if (!names) {
    names = liveRevision(scope).then((live) =>
      Object.entries(liveRunPolicy(live?.run_policy)?.keys ?? {})
        .filter(([, declaration]) => declaration.share === "cloud")
        .map(([name]) => name),
    );
    reads.set(at, names);
  }
  return names;
}

/**
 * Only the values of keys the live policy shares: a name it doesn't
 * declare `share: cloud` is left out, whatever a hook or a report sent.
 */
export async function onlyShared(
  scope: Scope,
  keys: Readonly<Record<string, string>> | undefined,
): Promise<Record<string, string>> {
  const given = Object.entries(keys ?? {});
  if (given.length === 0) return {};
  const names = new Set(await sharedNamesIn(scope));
  return Object.fromEntries(given.filter(([name]) => names.has(name)));
}

/** The shared keys' names in an environment, worth a breakdown each. */
export async function sharedKeyNames(
  context: WorkspaceContext,
  environmentSlug: string,
): Promise<string[]> {
  requireCapability(context, "workspace:read");
  const environment = await findEnvironment(context, environmentSlug);
  return sharedNamesIn({
    manager: context.manager,
    workspaceId: context.workspaceId,
    environmentId: environment.id,
  });
}
