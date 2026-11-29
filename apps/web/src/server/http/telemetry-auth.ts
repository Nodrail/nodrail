import "server-only";
import { z } from "zod";
import type { EntityManager } from "typeorm";
import {
  AppError,
  requireCapability,
  withRuntime,
  type RuntimeContext,
} from "@/server/db/context";
import {
  withPersonalToken,
  type TokenContext,
} from "@/server/db/token-context";
import { installationPerson } from "@/server/modules/usage/sessions";

/** Where a kept point belongs: decided by the credential, never by a point. */
export type UsagePlace = {
  environmentId: string;
  installationId: string | null;
  agentId: string | null;
  userId: string | null;
  projectId: string | null;
};

export type TelemetryWriter = {
  manager: EntityManager;
  workspaceId: string;
  /** The place for one export resource; null when it names none we know. */
  place(resource: Record<string, string>): Promise<UsagePlace | null>;
};

const environmentSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

/**
 * Whether the workspace already knows the project: enrolled, published,
 * observed or reported. A resource attribute is the sender's word only, so
 * an id nobody has heard of names no project, and its usage shows under
 * "No project" rather than as a repo of its own.
 */
async function knownProject(
  manager: EntityManager,
  workspaceId: string,
  projectId: string,
) {
  const [row]: { known: boolean }[] = await manager.query(
    `SELECT EXISTS (SELECT 1 FROM nodrail.enrolled_projects
                    WHERE workspace_id = $1 AND project_id = $2)
         OR EXISTS (SELECT 1 FROM nodrail.intended_revisions
                    WHERE workspace_id = $1 AND project_id = $2)
         OR EXISTS (SELECT 1 FROM nodrail.inventory_reports
                    WHERE workspace_id = $1 AND project_id = $2)
         OR EXISTS (SELECT 1 FROM nodrail.reported_events
                    WHERE workspace_id = $1 AND project_id = $2) AS known`,
    [workspaceId, projectId],
  );
  return row?.known === true;
}

/**
 * Who sends the agents' own telemetry. A machine credential (`ndr_…`, scope
 * `telemetry:write`) decides workspace, environment, installation, agent,
 * project and person, and the export's resource attributes are ignored. A
 * personal token (`ndp_…`, `inventory:write`) decides workspace and person;
 * the resource's `nodrail.environment` picks the environment (else the
 * default one) and `nodrail.project.id` the project, when the workspace
 * knows that project. Anything else is UNAUTHENTICATED.
 *
 * `admitted` runs once the credential is checked and before the write
 * transaction opens, so reading the export, which waits on the sender,
 * holds no connection and no lock.
 */
export async function withTelemetryWriter<T>(
  token: string,
  run: (writer: TelemetryWriter) => Promise<T>,
  admitted?: () => Promise<void>,
): Promise<T> {
  if (token.startsWith("ndr_"))
    return withRuntime(
      token,
      "telemetry:write",
      async (context) => run(await machineWriter(context)),
      { admitted },
    );
  if (token.startsWith("ndp_"))
    return withPersonalToken(
      token,
      { scope: "inventory:write", access: "write" },
      (context) => {
        requireCapability(context, "workspace:read");
        return run(personalWriter(context));
      },
      admitted,
    );
  throw new AppError("UNAUTHENTICATED");
}

/** A machine credential's writer: every point where the credential is. */
async function machineWriter(
  context: RuntimeContext,
): Promise<TelemetryWriter> {
  const place: UsagePlace = {
    environmentId: context.environmentId,
    installationId: context.installationId,
    agentId: context.agentId,
    userId: await installationPerson(context),
    projectId: context.enrollmentProjectId ?? null,
  };
  return {
    manager: context.manager,
    workspaceId: context.workspaceId,
    place: async () => place,
  };
}

/**
 * A personal token's writer: its person, and the environment and known
 * project each resource names, each looked up once per export.
 */
function personalWriter(context: TokenContext): TelemetryWriter {
  const { manager, workspaceId } = context;
  const environmentOf = once(async (slug: string) => {
    const [row]: { id: string }[] = await manager.query(
      slug === ""
        ? `SELECT e.id FROM nodrail.workspaces w
           JOIN nodrail.environments e
             ON e.workspace_id = w.id AND e.id = w.default_environment_id
           WHERE w.id = $1`
        : `SELECT id FROM nodrail.environments
           WHERE workspace_id = $1 AND slug = $2`,
      slug === "" ? [workspaceId] : [workspaceId, slug],
    );
    return row?.id ?? null;
  });
  const projectOf = once(async (id: string) =>
    (await knownProject(manager, workspaceId, id)) ? id : null,
  );
  return {
    manager,
    workspaceId,
    place: async (resource) => {
      const slug = resource["nodrail.environment"];
      if (slug !== undefined && !environmentSlug.safeParse(slug).success)
        return null;
      const environmentId = await environmentOf(slug ?? "");
      if (!environmentId) return null;
      const project = z.uuid().safeParse(resource["nodrail.project.id"]);
      return {
        environmentId,
        installationId: null,
        agentId: null,
        userId: context.principal.userId,
        projectId: project.success ? await projectOf(project.data) : null,
      };
    },
  };
}

/** `look`, asked at most once per key. */
function once<T>(look: (key: string) => Promise<T>) {
  const seen = new Map<string, Promise<T>>();
  return (key: string) => {
    if (!seen.has(key)) seen.set(key, look(key));
    return seen.get(key)!;
  };
}
