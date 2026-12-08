import { deliverSoon } from "@/server/notifications/deliver-soon";
import { webhooksQueued } from "@/server/notifications/webhook-events";
import { guardStopRun } from "@/server/modules/stops";
import { runtimeRoute } from "@/server/runtime-api";

/** A loop guard with `then: stop_run` stopped a run on the host. */
export const POST = runtimeRoute("decisions:write", async (context, call) => {
  const stopped = await guardStopRun(context, call.body);
  if (webhooksQueued(context)) deliverSoon();
  return stopped;
});
