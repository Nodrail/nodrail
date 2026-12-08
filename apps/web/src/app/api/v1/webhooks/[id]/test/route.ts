import { environmentQuery } from "@/contracts/v1/public-api";
import { deliverSoon } from "@/server/notifications/deliver-soon";
import { testWebhook } from "@/server/modules/webhooks";
import { publicRoute } from "@/server/public-api/route";

/** Sends a signed `webhook.test` event to the webhook, after this answer. */
export const POST = publicRoute<{ id: string }>(
  { scope: "workspace:settings", access: "write", query: environmentQuery },
  async (context, call) => {
    const delivery = await testWebhook(context, call.params.id);
    deliverSoon();
    return delivery;
  },
);
