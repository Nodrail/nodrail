import { environmentQuery } from "@/contracts/v1/public-api";
import { deleteWebhook } from "@/server/modules/webhooks";
import { publicRoute } from "@/server/public-api/route";

/** Deletes a webhook: its secret goes, and what was queued for it is dropped. */
export const DELETE = publicRoute<{ id: string }>(
  { scope: "workspace:settings", access: "write", query: environmentQuery },
  (context, call) => deleteWebhook(context, call.params.id),
);
