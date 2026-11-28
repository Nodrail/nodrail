import { recordTouches } from "@/server/modules/coordination";
import { runtimeRoute } from "@/server/runtime-api";

/** The paths a call changes, as digests, and the path locks it needs. */
export const POST = runtimeRoute("decisions:write", (context, call) =>
  recordTouches(context, call.body),
);
