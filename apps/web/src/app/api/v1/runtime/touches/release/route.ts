import { releaseTouches } from "@/server/modules/coordination";
import { runtimeRoute } from "@/server/runtime-api";

/** What a call that never changed its paths told: its touches and the locks it took. */
export const POST = runtimeRoute("decisions:write", (context, call) =>
  releaseTouches(context, call.body),
);
