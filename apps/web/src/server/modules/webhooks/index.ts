import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  compileEventNotification,
  keysRead,
} from "@/contracts/v1/shapes-engine";
import {
  createWebhookInput,
  MAX_WEBHOOK_ENDPOINTS,
  RECENT_DELIVERIES,
  TEST_EVENTS_PER_MINUTE,
  type CreatedWebhookDto,
  type WebhookDeliveryDto,
  type WebhookEndpointDto,
  type WebhookKind,
  type WebhookListDto,
} from "@/contracts/v1/webhooks";
import {
  AppError,
  parseInput,
  parseRows,
  requireCapability,
  type WorkspaceContext,
} from "@/server/db/context";
import { recordAudit } from "@/server/modules/audit";
import type { PublishRevisionInput } from "@/contracts/v1/inventory";
import { urlProblem } from "@/server/notifications/webhook-address";
import { placeSlugs } from "@/server/notifications/webhook-events";
import {
  newWebhookSecret,
  sealSecret,
  webhooksConfigured,
} from "@/server/notifications/webhook-secrets";

/**
 * A workspace's webhook endpoints (J4): what an admin configures, by the
 * name `notifications.<n>.to.webhook` gives. The signing secret is shown
 * once, when the endpoint is made, and kept sealed; an endpoint is never
 * edited, so a new URL or secret is a new endpoint. Deleting one drops
 * what was still queued for it. Each change is in Activity.
 */

const endpointRow = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  secret_hint: z.string(),
  created_by: z.string().nullable(),
  created_at: z.date(),
});

const deliveryRow = z.object({
  id: z.string(),
  endpoint_id: z.string(),
  kind: z.string(),
  state: z.enum(["pending", "sending", "delivered", "failed", "dropped"]),
  attempts: z.number(),
  last_error: z.string().nullable(),
  created_at: z.date(),
  delivered_at: z.date().nullable(),
  available_at: z.date(),
});

const toDelivery = (row: z.infer<typeof deliveryRow>): WebhookDeliveryDto => ({
  id: row.id,
  type: row.kind as WebhookKind,
  state: row.state,
  attempts: row.attempts,
  lastError: row.last_error,
  createdAt: row.created_at.toISOString(),
  deliveredAt: row.delivered_at?.toISOString() ?? null,
  nextAttemptAt:
    row.state === "pending" ? row.available_at.toISOString() : null,
});

const toEndpoint = (
  row: z.infer<typeof endpointRow>,
  deliveries: WebhookDeliveryDto[],
): WebhookEndpointDto => ({
  id: row.id,
  name: row.name,
  url: row.url,
  secretHint: row.secret_hint,
  createdBy: row.created_by,
  createdAt: row.created_at.toISOString(),
  deliveries,
});

const selectEndpoints = `
  SELECT h.id, h.name, h.url, h.secret_hint, u.display_name AS created_by,
         h.created_at
  FROM nodrail.webhook_endpoints h
  LEFT JOIN nodrail.users u ON u.id = h.created_by
  WHERE h.workspace_id = $1 AND h.deleted_at IS NULL`;

async function endpointsOf(context: WorkspaceContext, id?: string) {
  const rows = parseRows(
    endpointRow,
    await context.manager.query(
      `${selectEndpoints} AND ($2::uuid IS NULL OR h.id = $2)
       ORDER BY h.name LIMIT ${MAX_WEBHOOK_ENDPOINTS}`,
      [context.workspaceId, id ?? null],
    ),
  );
  if (!rows.length) return [];
  const deliveries = parseRows(
    deliveryRow,
    await context.manager.query(
      `SELECT d.id, d.endpoint_id, d.kind, d.state, d.attempts, d.last_error,
              d.created_at, d.delivered_at, d.available_at
       FROM unnest($2::uuid[]) AS e(id)
       CROSS JOIN LATERAL (
         SELECT o.id, o.endpoint_id, o.kind, o.state, o.attempts, o.last_error,
                o.created_at, o.delivered_at, o.available_at
         FROM nodrail.notification_outbox o
         WHERE o.workspace_id = $1 AND o.channel = 'webhook'
           AND o.endpoint_id = e.id
         ORDER BY o.created_at DESC, o.id DESC LIMIT ${RECENT_DELIVERIES}
       ) d`,
      [context.workspaceId, rows.map(({ id }) => id)],
    ),
  );
  return rows.map((row) =>
    toEndpoint(
      row,
      deliveries
        .filter(({ endpoint_id }) => endpoint_id === row.id)
        .map(toDelivery),
    ),
  );
}

/** Live endpoints and their last deliveries; for whoever manages settings. */
export async function listWebhooks(
  context: WorkspaceContext,
): Promise<WebhookListDto> {
  requireCapability(context, "workspace:settings");
  return {
    endpoints: await endpointsOf(context),
    configured: webhooksConfigured(),
  };
}

/** A new endpoint and its secret, shown this once; a live name is taken. */
export async function createWebhook(
  context: WorkspaceContext,
  rawInput: unknown,
): Promise<CreatedWebhookDto> {
  requireCapability(context, "workspace:settings");
  const input = parseInput(createWebhookInput, rawInput);
  const problem = urlProblem(input.url);
  if (problem) throw new AppError("INVALID_INPUT", problem);
  if (!webhooksConfigured())
    throw new AppError(
      "INVALID_INPUT",
      "This deployment can't sign webhooks yet: set WEBHOOK_SECRETS_KEY.",
    );
  const [{ live }]: { live: number }[] = await context.manager.query(
    `SELECT count(*)::int AS live FROM nodrail.webhook_endpoints
     WHERE workspace_id = $1 AND deleted_at IS NULL`,
    [context.workspaceId],
  );
  if (live >= MAX_WEBHOOK_ENDPOINTS)
    throw new AppError(
      "INVALID_INPUT",
      `A workspace has at most ${MAX_WEBHOOK_ENDPOINTS} webhooks. Delete one first.`,
    );
  const id = randomUUID();
  const secret = newWebhookSecret();
  const inserted: unknown[] = await context.manager.query(
    `INSERT INTO nodrail.webhook_endpoints
       (id, workspace_id, name, url, secret_sealed, secret_hint, created_by)
     SELECT $1, $2, $3, $4, $5, $6, $7
     WHERE NOT EXISTS (
       SELECT 1 FROM nodrail.webhook_endpoints
       WHERE workspace_id = $2 AND name = $3 AND deleted_at IS NULL)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      id,
      context.workspaceId,
      input.name,
      input.url,
      sealSecret(secret, { workspaceId: context.workspaceId, endpointId: id }),
      secret.slice(-4),
      context.principal.userId,
    ],
  );
  if (!inserted.length) throw new AppError("ALREADY_EXISTS");
  await recordAudit(context, {
    eventType: "webhook.created",
    decisionCode: "webhook_created",
    payload: { subject: input.name, detail: new URL(input.url).host },
  });
  const [endpoint] = await endpointsOf(context, id);
  return { endpoint: endpoint!, secret };
}

/**
 * Deletes an endpoint: its secret goes, and whatever was still queued for
 * it is dropped, a send in flight included (it settles as superseded).
 */
export async function deleteWebhook(
  context: WorkspaceContext,
  id: string,
): Promise<{ deleted: true }> {
  requireCapability(context, "workspace:settings");
  if (!z.uuid().safeParse(id).success) throw new AppError("NOT_FOUND");
  // A CTE, so the query answers the rows (an UPDATE answers its count too).
  const [row]: { name: string }[] = await context.manager.query(
    `WITH deleted AS (
       UPDATE nodrail.webhook_endpoints
       SET deleted_at = clock_timestamp(), secret_sealed = NULL
       WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL
       RETURNING name
     ) SELECT name FROM deleted`,
    [context.workspaceId, id],
  );
  if (!row) throw new AppError("NOT_FOUND");
  await context.manager.query(
    `UPDATE nodrail.notification_outbox SET state = 'dropped'
     WHERE workspace_id = $1 AND endpoint_id = $2
       AND state IN ('pending', 'sending')`,
    [context.workspaceId, id],
  );
  await recordAudit(context, {
    eventType: "webhook.deleted",
    decisionCode: "webhook_deleted",
    payload: { subject: row.name },
  });
  return { deleted: true };
}

/**
 * Queues a `webhook.test` delivery to the endpoint, signed as any other,
 * so an admin can see the receiver answer. Sent after the response.
 */
export async function testWebhook(
  context: WorkspaceContext,
  id: string,
): Promise<WebhookDeliveryDto> {
  requireCapability(context, "workspace:settings");
  if (!z.uuid().safeParse(id).success) throw new AppError("NOT_FOUND");
  // Locked, so concurrent tests count each other.
  const [endpoint]: { id: string }[] = await context.manager.query(
    `SELECT id FROM nodrail.webhook_endpoints
     WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE`,
    [context.workspaceId, id],
  );
  if (!endpoint) throw new AppError("NOT_FOUND");
  const [{ recent }]: { recent: number }[] = await context.manager.query(
    `SELECT count(*)::int AS recent FROM nodrail.notification_outbox
     WHERE workspace_id = $1 AND endpoint_id = $2 AND kind = 'webhook.test'
       AND created_at > clock_timestamp() - interval '1 minute'`,
    [context.workspaceId, id],
  );
  if (recent >= TEST_EVENTS_PER_MINUTE)
    throw new AppError(
      "RATE_LIMITED",
      `At most ${TEST_EVENTS_PER_MINUTE} test events a minute per webhook. Try again shortly.`,
    );
  const place = await placeSlugs(context, null);
  const [row] = parseRows(
    deliveryRow,
    await context.manager.query(
      `INSERT INTO nodrail.notification_outbox
         (workspace_id, kind, channel, endpoint_id, payload_safe, dedupe_key)
       VALUES ($1, 'webhook.test', 'webhook', $2, $3::jsonb, $4)
       RETURNING id, endpoint_id, kind, state, attempts, last_error,
                 created_at, delivered_at, available_at`,
      [
        context.workspaceId,
        id,
        JSON.stringify({
          ...place,
          project: null,
          notification: null,
          data: { message: "A test event from Nodrail." },
        }),
        `webhook.test:${randomUUID()}`,
      ],
    ),
  );
  return toDelivery(row!);
}

type Declared = NonNullable<PublishRevisionInput["notifications"]>;

/**
 * A published revision's webhook notifications, checked as the engine
 * checks them, each naming a live endpoint here: what apply refuses, it
 * says, as it does for a verifier no admin configured.
 */
export async function validateNotifications(
  context: WorkspaceContext,
  notifications: Declared | undefined,
) {
  if (!notifications?.length) return;
  const problems: string[] = [];
  for (const note of notifications)
    compileEventNotification(
      note,
      keysRead(note),
      [note.name],
      (_, at, message) =>
        problems.push(`notifications.${at.join(".")}: ${message}`),
    );
  if (problems.length)
    throw new AppError("INVALID_INPUT", problems.slice(0, 5).join("\n"));
  const names = [...new Set(notifications.map(({ webhook }) => webhook))];
  const live: { name: string }[] = await context.manager.query(
    `SELECT name FROM nodrail.webhook_endpoints
     WHERE workspace_id = $1 AND name = ANY($2::text[]) AND deleted_at IS NULL`,
    [context.workspaceId, names],
  );
  const missing = names.filter(
    (name) => !live.some((row) => row.name === name),
  );
  if (missing.length)
    throw new AppError(
      "INVALID_INPUT",
      `Ask a workspace admin to add these webhooks in Settings → Webhooks: ${missing.join(", ")}.`,
    );
}

/** Keeps the revision's notifications with its intended revision. */
export async function pinNotifications(
  context: WorkspaceContext,
  where: { environmentId: string; projectId: string; revision: string },
  notifications: Declared | undefined,
) {
  await context.manager.query(
    `UPDATE nodrail.intended_revisions SET notifications = $5::jsonb
     WHERE workspace_id = $1 AND environment_id = $2 AND project_id = $3
       AND revision = $4 AND notifications IS DISTINCT FROM $5::jsonb`,
    [
      context.workspaceId,
      where.environmentId,
      where.projectId,
      where.revision,
      JSON.stringify(notifications ?? []),
    ],
  );
}

/** Whether the intended revision keeps exactly these notifications. */
export async function notificationsCurrent(
  context: WorkspaceContext,
  where: { environmentId: string; projectId: string; revision: string },
  notifications: Declared | undefined,
) {
  const [row]: { same: boolean }[] = await context.manager.query(
    `SELECT notifications = $5::jsonb AS same FROM nodrail.intended_revisions
     WHERE workspace_id = $1 AND environment_id = $2 AND project_id = $3
       AND revision = $4`,
    [
      context.workspaceId,
      where.environmentId,
      where.projectId,
      where.revision,
      JSON.stringify(notifications ?? []),
    ],
  );
  return row?.same ?? !notifications?.length;
}
