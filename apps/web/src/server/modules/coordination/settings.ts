import "server-only";
import {
  environmentSettingsBody,
  type EnvironmentSettingsDto,
} from "@/contracts/v1/coordination";
import {
  parseInput,
  requireCapability,
  type WorkspaceContext,
} from "@/server/db/context";
import { recordAudit } from "@/server/modules/audit";
import { findEnvironment } from "@/server/modules/workspaces";

/** An environment's coordination settings: when a live session is idle. */
export async function environmentSettings(
  context: WorkspaceContext,
  slug: string,
): Promise<EnvironmentSettingsDto> {
  requireCapability(context, "workspace:read");
  const environment = await findEnvironment(context, slug);
  const [row]: { idle_after_seconds: number }[] = await context.manager.query(
    `SELECT idle_after_seconds FROM nodrail.environments
     WHERE workspace_id = $1 AND id = $2`,
    [context.workspaceId, environment.id],
  );
  return {
    environment: environment.slug,
    idleAfterSeconds: row!.idle_after_seconds,
  };
}

/** Sets how long a live session may go without a tool call before it is idle. */
export async function updateEnvironmentSettings(
  context: WorkspaceContext,
  slug: string,
  rawInput: unknown,
): Promise<EnvironmentSettingsDto> {
  requireCapability(context, "workspace:settings");
  const { idleAfterSeconds } = parseInput(environmentSettingsBody, rawInput);
  const environment = await findEnvironment(context, slug);
  await context.manager.query(
    `UPDATE nodrail.environments SET idle_after_seconds = $3
     WHERE workspace_id = $1 AND id = $2`,
    [context.workspaceId, environment.id, idleAfterSeconds],
  );
  await recordAudit(context, {
    eventType: "workspace.updated",
    decisionCode: "workspace_updated",
    environmentId: environment.id,
    payload: {
      subject: environment.name,
      detail: `Sessions are idle after ${idleAfterSeconds} s without a tool call`,
    },
  });
  return { environment: environment.slug, idleAfterSeconds };
}
