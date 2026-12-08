import { z } from "zod";
import { environmentQuery } from "@/contracts/v1/public-api";
import {
  createWebhookInput,
  webhookStates,
  WEBHOOK_KINDS,
} from "@/contracts/v1/webhooks";
import { operation } from "./operation";

// J4: the workspace's webhook endpoints, which a published revision's
// `notifications.<n>.to.webhook` names, and their deliveries.

const at = z.iso.datetime();
const settings = { management: "workspace:settings" } as const;

const delivery = z.object({
  id: z.uuid().describe("The event's id, as Nodrail-Event-Id says it"),
  type: z.enum(WEBHOOK_KINDS),
  state: z.enum(webhookStates),
  attempts: z.number().int(),
  last_error: z
    .string()
    .nullable()
    .describe("A short code such as http_500, timeout or refused_address"),
  created_at: at,
  delivered_at: at.nullable(),
  next_attempt_at: at.nullable(),
});

const endpoint = z.object({
  id: z.uuid(),
  name: z.string(),
  url: z.string(),
  secret_hint: z.string().describe("The secret's last four characters"),
  created_by: z.string().nullable(),
  created_at: at,
  deliveries: z.array(delivery).describe("The last ten, newest first"),
});

export const webhookOperations = [
  operation("get", "/webhooks", "List webhooks and their last deliveries", {
    auth: settings,
    query: environmentQuery,
    result: z.object({
      endpoints: z.array(endpoint),
      configured: z
        .boolean()
        .describe(
          "False when the deployment can't sign: no webhook can be added",
        ),
    }),
  }),
  operation("post", "/webhooks", "Add a webhook; its secret is shown once", {
    auth: settings,
    query: environmentQuery,
    body: createWebhookInput,
    result: z.object({
      endpoint,
      secret: z
        .string()
        .describe("whsec_…: sign-checking key, in this answer only"),
    }),
    errors: {
      "409": "ALREADY_EXISTS: a live webhook has this name",
      "422":
        "INVALID_INPUT: not https, a private address, the limit reached, or no WEBHOOK_SECRETS_KEY",
    },
  }),
  operation(
    "delete",
    "/webhooks/{id}",
    "Delete a webhook and drop what is queued for it",
    {
      auth: settings,
      query: environmentQuery,
      result: z.object({ deleted: z.literal(true) }),
    },
  ),
  operation("post", "/webhooks/{id}/test", "Send a signed test event", {
    auth: settings,
    query: environmentQuery,
    body: z.unknown(),
    result: delivery,
    errors: { "429": "RATE_LIMITED: ten test events a minute per webhook" },
  }),
];
