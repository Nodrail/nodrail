"use server";

import type { ActionResult } from "@/components/app/action-result";
import { runWorkspaceAction } from "@/features/shell/load-view";
import type {
  CreatedWebhookDto,
  WebhookDeliveryDto,
} from "@/contracts/v1/webhooks";
import {
  createWebhook,
  deleteWebhook,
  testWebhook,
} from "@/server/modules/webhooks";
import { deliverSoon } from "@/server/notifications/deliver-soon";

const messages = {
  FORBIDDEN: "Only a workspace admin manages webhooks.",
  ALREADY_EXISTS: "A webhook already has this name. Pick another.",
  RATE_LIMITED: "Too many test events. Wait a minute.",
  INVALID_INPUT:
    "Name it with lowercase letters, digits and -, and give an https:// URL.",
};

/** The signing secret comes back once, in the answer, and is never readable again. */
export async function createWebhookAction(
  workspace: string,
  _previous: ActionResult<CreatedWebhookDto>,
  data: FormData,
): Promise<ActionResult<CreatedWebhookDto>> {
  const result = await runWorkspaceAction(
    workspace,
    (context) =>
      createWebhook(context, { name: data.get("name"), url: data.get("url") }),
    messages,
  );
  return result.status === "ok"
    ? { status: "ok", data: result.value, message: "Webhook added." }
    : result;
}

export async function deleteWebhookAction(
  workspace: string,
  id: string,
): Promise<ActionResult> {
  const result = await runWorkspaceAction(
    workspace,
    (context) => deleteWebhook(context, id),
    messages,
  );
  return result.status === "ok"
    ? { status: "ok", message: "Webhook deleted." }
    : result;
}

/** Queues a signed test event; it goes once this answer is sent. */
export async function testWebhookAction(
  workspace: string,
  id: string,
): Promise<ActionResult<WebhookDeliveryDto>> {
  const result = await runWorkspaceAction(
    workspace,
    (context) => testWebhook(context, id),
    messages,
  );
  if (result.status !== "ok") return result;
  deliverSoon();
  return {
    status: "ok",
    data: result.value,
    message: "Test event queued. Reload to see how the receiver answered.",
  };
}
