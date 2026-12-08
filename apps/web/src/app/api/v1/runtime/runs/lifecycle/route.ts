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
  (context, call) => recordLifecycle(context, call.body),
);
