import { z } from "zod";
import {
  EVENT_TYPES,
  LIMITS,
  webhookName,
  whereDecl,
  type EventType,
} from "./shapes-engine";

/**
 * Signed webhooks (J4). An admin configures an endpoint by name; a
 * published revision's `notifications` name it in `to.webhook` and say
 * which of the control plane's events go there, filtered by `where`, with
 * the `fields` picked. Each delivery is a versioned JSON envelope, signed
 * with HMAC-SHA256 over `<timestamp>.<body>`:
 *
 *     Nodrail-Signature: t=<unix seconds>,v1=<hex>
 *     Nodrail-Event-Id: <the envelope's id, the same on every retry>
 */

export { EVENT_TYPES, type EventType };

/** What a delivery can be about: an event, or an admin's test. */
export const WEBHOOK_KINDS = [...EVENT_TYPES, "webhook.test"] as const;
export type WebhookKind = (typeof WEBHOOK_KINDS)[number];

/** The envelope's version; a receiver reads `version` before `data`. */
export const WEBHOOK_VERSION = 1;
/** Endpoints one workspace may have at once. */
export const MAX_WEBHOOK_ENDPOINTS = 20;
/** Webhook notifications one published revision may declare. */
export const MAX_WEBHOOK_NOTIFICATIONS = 50;
/** Deliveries listed with each endpoint. */
export const RECENT_DELIVERIES = 10;
/** Test events an endpoint takes per minute. */
export const TEST_EVENTS_PER_MINUTE = 10;
/** How far a signature's time may be from a receiver's clock. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export const SIGNATURE_HEADER = "Nodrail-Signature";
export const EVENT_ID_HEADER = "Nodrail-Event-Id";
export const EVENT_TYPE_HEADER = "Nodrail-Event-Type";

export { webhookName };

/** An https URL, or http to a loopback host where a deployment allows it. */
export const webhookUrl = z
  .string()
  .trim()
  .min(8)
  .max(2000)
  .refine((text) => {
    try {
      const url = new URL(text);
      return (
        (url.protocol === "https:" || url.protocol === "http:") &&
        !url.username &&
        !url.password &&
        !url.hash
      );
    } catch {
      return false;
    }
  }, "An https:// URL, without credentials or a #fragment");

export const createWebhookInput = z
  .object({ name: webhookName, url: webhookUrl })
  .strict();
export type CreateWebhookInput = z.infer<typeof createWebhookInput>;

/**
 * One webhook notification of a published revision, as declared. The
 * server compiles it again against the event's shape before keeping it.
 */
export const webhookNotificationInput = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
    event: z.enum(EVENT_TYPES),
    where: whereDecl.optional(),
    fields: z
      .array(
        z
          .string()
          .regex(/^[a-z][a-z0-9_]{0,62}(?:\.[a-z][a-z0-9_]{0,62}){0,5}$/),
      )
      .max(LIMITS.columns)
      .default([]),
    webhook: webhookName,
  })
  .strict();
export type WebhookNotificationInput = z.infer<typeof webhookNotificationInput>;

export const webhookNotificationsInput = z
  .array(webhookNotificationInput)
  .max(MAX_WEBHOOK_NOTIFICATIONS)
  .refine(
    (list) => new Set(list.map(({ name }) => name)).size === list.length,
    "each name once",
  );

export const webhookStates = [
  "pending",
  "sending",
  "delivered",
  "failed",
  "dropped",
] as const;
export type WebhookDeliveryState = (typeof webhookStates)[number];

export type WebhookDeliveryDto = {
  /** The event's id, as `Nodrail-Event-Id` says it. */
  id: string;
  type: WebhookKind;
  state: WebhookDeliveryState;
  attempts: number;
  /** A short code such as `http_500` or `timeout`; never the response. */
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
  /** When the next attempt is due, while one is. */
  nextAttemptAt: string | null;
};

export type WebhookEndpointDto = {
  id: string;
  name: string;
  url: string;
  /** The secret's last four characters: enough to tell which one you hold. */
  secretHint: string;
  createdBy: string | null;
  createdAt: string;
  deliveries: WebhookDeliveryDto[];
};

export type WebhookListDto = {
  endpoints: WebhookEndpointDto[];
  /** False when the deployment has no WEBHOOK_SECRETS_KEY: none can be added. */
  configured: boolean;
};

/** A new endpoint and its signing secret: shown this once, never again. */
export type CreatedWebhookDto = {
  endpoint: WebhookEndpointDto;
  secret: string;
};

/** What a receiver gets, as JSON: `data` holds the picked fields only. */
export type WebhookEnvelope = {
  version: typeof WEBHOOK_VERSION;
  id: string;
  type: WebhookKind;
  created_at: string;
  workspace: string;
  environment: string | null;
  /**
   * The project whose published revision declares the notification (a
   * notification covers the whole environment, whichever project's run the
   * event is in); null for a test.
   */
  project: { id: string; name: string } | null;
  /** The notification in nodrail.yaml that sent it; null for a test. */
  notification: string | null;
  data: Record<string, unknown>;
};
