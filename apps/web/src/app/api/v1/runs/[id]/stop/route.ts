import { deliverSoon } from "@/server/notifications/deliver-soon";
import { webhooksQueued } from "@/server/notifications/webhook-events";
import { environmentQuery } from "@/contracts/v1/public-api";
import { stopRun } from "@/server/modules/stops";
import { publicRoute } from "@/server/public-api/route";

export const PATCH = publicRoute<{ id: string }>(
  { scope: "agents:manage", access: "write", query: environmentQuery },
  async (context, call) => {
    const stopped = await stopRun(
      context,
      call.environment,
      call.params.id,
      call.body,
    );
    if (webhooksQueued(context)) deliverSoon();
    return stopped;
  },
);
