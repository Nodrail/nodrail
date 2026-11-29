import { environmentQuery } from "@/contracts/v1/public-api";
import { getRunUsage } from "@/server/modules/usage/reads";
import { publicRoute } from "@/server/public-api/route";

/** A run's usage, as the agents' own telemetry measured it. */
export const GET = publicRoute<{ id: string }>(
  { scope: "read", access: "read", query: environmentQuery },
  (context, call) => getRunUsage(context, call.environment, call.params.id),
);
