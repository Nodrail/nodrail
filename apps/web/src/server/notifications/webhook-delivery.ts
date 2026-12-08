import "server-only";
import {
  WEBHOOK_VERSION,
  type WebhookEnvelope,
  type WebhookKind,
} from "@/contracts/v1/webhooks";
import { asNotifier } from "@/server/db/context";
import {
  beginDelivery,
  readyToSend,
  SEND_SECONDS,
  sendClaimed,
  type Claimed,
  type DeliveryScope,
} from "./notification-claims";
import type { DeliveryResult } from "./delivery";
import { sendWebhook, WebhookError, type SendWebhook } from "./webhook-sender";
import { openSecret, webhookKeyState } from "./webhook-secrets";

const BATCH = 25;

/** What an event's outbox row holds besides its kind: names and the data. */
type WebhookPayload = {
  workspace?: string;
  environment?: string | null;
  project?: { id: string; name: string } | null;
  notification?: string | null;
  data?: Record<string, unknown>;
};

/** The JSON a receiver gets; its id is the row's, the same on every retry. */
export function envelopeOf(item: Claimed): WebhookEnvelope {
  const payload = item.payload_safe as unknown as WebhookPayload;
  return {
    version: WEBHOOK_VERSION,
    id: item.id,
    type: item.kind as unknown as WebhookKind,
    created_at: item.created_at.toISOString(),
    workspace: payload.workspace ?? "",
    environment: payload.environment ?? null,
    project: payload.project ?? null,
    notification: payload.notification ?? null,
    data: payload.data ?? {},
  };
}

/**
 * One webhook delivery: claimed under a lease, dropped if its endpoint was
 * deleted, sent outside any transaction, then settled as an email is.
 */
async function deliverNextWebhook(send: SendWebhook, scope: DeliveryScope) {
  const item = await beginDelivery(scope, "webhook");
  if (!item || item === "dropped") return item;
  let endpoint: { url: string; secret_sealed: string } | undefined;
  const ready = await readyToSend(item, async (manager) => {
    [endpoint] = await manager.query(
      `SELECT url, secret_sealed FROM nodrail.webhook_endpoints
       WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [item.workspace_id, item.endpoint_id],
    );
    return endpoint !== undefined;
  });
  if (ready !== "ready") return ready;
  const { url, secret_sealed } = endpoint!;
  return sendClaimed(item, () =>
    send(
      {
        url,
        secret: opened(secret_sealed, item),
        envelope: envelopeOf(item),
      },
      AbortSignal.timeout(SEND_SECONDS * 1000),
    ),
  );
}

/** The endpoint's secret; one no key in the ring opens fails as such. */
function opened(sealed: string, item: Claimed) {
  try {
    return openSecret(sealed, {
      workspaceId: item.workspace_id,
      endpointId: item.endpoint_id!,
    });
  } catch {
    throw new WebhookError("secret_unreadable");
  }
}

/**
 * How long a webhook delivery may wait for a deployment with no signing
 * key (WEBHOOK_SECRETS_KEY unset) before it fails, as `not_configured`,
 * rather than going out days late. A key that is set but malformed is an
 * operator's mistake to fix: what is queued waits for it.
 */
export const UNSIGNED_LIMIT_HOURS = 24;

/** Fails the webhook deliveries that waited too long for a signing key. */
export function failUnsigned(scope: DeliveryScope = {}) {
  return asNotifier(async (manager) => {
    const rows: unknown[] = await manager.query(
      `WITH failed AS (
         UPDATE nodrail.notification_outbox
         SET state = 'failed', last_error = 'not_configured'
         WHERE channel = 'webhook' AND state = 'pending'
           AND created_at <= clock_timestamp() - make_interval(hours => $1)
           AND ($2::uuid IS NULL OR workspace_id = $2)
         RETURNING id
       ) SELECT id FROM failed`,
      [UNSIGNED_LIMIT_HOURS, scope.workspaceId ?? null],
    );
    return rows.length;
  });
}

/**
 * At least once, as email: a crash after the receiver answered can repeat
 * a delivery (the same `Nodrail-Event-Id`), never lose one. Without
 * WEBHOOK_SECRETS_KEY nothing can be signed, so everything stays queued.
 */
export async function deliverWebhooks(
  options: { send?: SendWebhook; batch?: number } & DeliveryScope = {},
): Promise<DeliveryResult> {
  const result: DeliveryResult = { delivered: 0, retried: 0, dropped: 0 };
  const keys = options.send ? "configured" : webhookKeyState();
  if (keys === "missing") {
    await failUnsigned({ workspaceId: options.workspaceId });
    return result;
  }
  if (keys === "invalid") {
    // Never the key itself: only what is wrong with it.
    console.error(
      "Webhook delivery is off: WEBHOOK_SECRETS_KEY has a key shorter than 32 characters; queued deliveries wait until it is fixed",
    );
    return result;
  }
  const send = options.send ?? sendWebhook;
  for (let attempt = 0; attempt < (options.batch ?? BATCH); attempt += 1) {
    const outcome = await deliverNextWebhook(send, {
      workspaceId: options.workspaceId,
    });
    if (outcome === null) break;
    if (outcome !== "superseded") result[outcome] += 1;
  }
  return result;
}
