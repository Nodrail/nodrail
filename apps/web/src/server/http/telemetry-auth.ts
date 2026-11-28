import "server-only";
import { z } from "zod";
import type { EntityManager } from "typeorm";
import { AppError, requireCapability, withRuntime } from "@/server/db/context";
import { withPersonalToken } from "@/server/db/token-context";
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
 * Who sends the agents' own telemetry. A machine credential (`ndr_…`, scope
 * `telemetry:write`) decides workspace, environment, installation, agent,
 * project and person, and the export's resource attributes are ignored. A
 * personal token (`ndp_…`, `inventory:write`) decides workspace and person;
 * the resource's `nodrail.environment` picks the environment (else the
 * default one) and `nodrail.project.id` the project. Anything else is
 * UNAUTHENTICATED.
 */
export async function withTelemetryWriter<T>(
  token: string,
  run: (writer: TelemetryWriter) => Promise<T>,
): Promise<T> {
  if (token.startsWith("ndr_"))
    return withRuntime(token, "telemetry:write", async (context) => {
      const place: UsagePlace = {
        environmentId: context.environmentId,
        installationId: context.installationId,
        agentId: context.agentId,
        userId: await installationPerson(context),
        projectId: context.enrollmentProjectId ?? null,
      };
      return run({
        manager: context.manager,
        workspaceId: context.workspaceId,
        place: async () => place,
      });
    });
  if (token.startsWith("ndp_"))
    return withPersonalToken(
      token,
      { scope: "inventory:write", access: "write" },
      async (context) => {
        requireCapability(context, "workspace:read");
        const environments = new Map<string, string | null>();
        const environmentOf = async (slug: string | undefined) => {
          const key = slug ?? "";
          if (!environments.has(key)) {
            const [row]: { id: string }[] = await context.manager.query(
              slug === undefined
                ? `SELECT e.id FROM nodrail.workspaces w
                   JOIN nodrail.environments e
                     ON e.workspace_id = w.id AND e.id = w.default_environment_id
                   WHERE w.id = $1`
                : `SELECT id FROM nodrail.environments
                   WHERE workspace_id = $1 AND slug = $2`,
              slug === undefined
                ? [context.workspaceId]
                : [context.workspaceId, slug],
            );
            environments.set(key, row?.id ?? null);
          }
          return environments.get(key)!;
        };
        return run({
          manager: context.manager,
          workspaceId: context.workspaceId,
          place: async (resource) => {
            const slug = resource["nodrail.environment"];
            if (slug !== undefined && !environmentSlug.safeParse(slug).success)
              return null;
            const environmentId = await environmentOf(slug);
            if (!environmentId) return null;
            const project = z.uuid().safeParse(resource["nodrail.project.id"]);
            return {
              environmentId,
              installationId: null,
              agentId: null,
              userId: context.principal.userId,
              projectId: project.success ? project.data : null,
            };
          },
        });
      },
    );
  throw new AppError("UNAUTHENTICATED");
}
