import { telemetryStanding } from "@/server/modules/budgets/telemetry-standing";
import { runtimeRoute } from "@/server/runtime-api";

/**
 * Where the live version's telemetry budgets stand for the host's run,
 * before a session, a subagent or a call starts. `model` is the declared
 * model of a subagent being started, for the budgets' model levers.
 */
export const GET = runtimeRoute("budgets:reserve", (context, { request }) =>
  telemetryStanding(context, Object.fromEntries(request.nextUrl.searchParams)),
);
