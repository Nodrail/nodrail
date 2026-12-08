import { deliverSoon } from "@/server/notifications/deliver-soon";
import { webhooksQueued } from "@/server/notifications/webhook-events";
import { recordLifecycle } from "@/server/modules/job-runs/ingest";
import { runtimeRoute } from "@/server/runtime-api";

/**
 * A job's attempt starting or ending, from a connected host
 * (`run.lifecycle`). Like a step, it takes the scope of recording what the
 * host decided or submitting a call, so every existing credential can
 * record it.
 */
export const POST = runtimeRoute(
  ["decisions:write", "actions:submit"],
  async (context, call) => {
    const stored = await recordLifecycle(context, call.body);
    // An attempt's end can queue webhook events; they go after the commit.
    if (webhooksQueued(context)) deliverSoon();
    return stored;
  },
);
