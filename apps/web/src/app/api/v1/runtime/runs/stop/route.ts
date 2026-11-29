import { guardStopRun } from "@/server/modules/stops";
import { runtimeRoute } from "@/server/runtime-api";

/** A loop guard with `then: stop_run` stopped a run on the host. */
export const POST = runtimeRoute("decisions:write", (context, call) =>
  guardStopRun(context, call.body),
);
