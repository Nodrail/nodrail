import { deliverSoon } from "@/server/notifications/deliver-soon";
import { webhooksQueued } from "@/server/notifications/webhook-events";
import { requestPermit } from "@/server/modules/runtime";
import { runtimeRoute } from "@/server/runtime-api";

export const POST = runtimeRoute<{ id: string }>(
  "permits:request",
  async (context, call) => {
    const permit = await requestPermit(context, call.params.id, call.body);
    if (webhooksQueued(context)) deliverSoon();
    return permit;
  },
);
