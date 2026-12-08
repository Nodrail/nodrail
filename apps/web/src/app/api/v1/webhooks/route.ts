import { environmentQuery } from "@/contracts/v1/public-api";
import { createWebhook, listWebhooks } from "@/server/modules/webhooks";
import { publicRoute } from "@/server/public-api/route";

/** The workspace's webhooks and their last deliveries; admins only. */
export const GET = publicRoute(
  { scope: "workspace:settings", access: "read", query: environmentQuery },
  (context) => listWebhooks(context),
);

/** Adds a webhook; its signing secret is in this answer only. */
export const POST = publicRoute(
  { scope: "workspace:settings", access: "write", query: environmentQuery },
  (context, call) => createWebhook(context, call.body),
);
