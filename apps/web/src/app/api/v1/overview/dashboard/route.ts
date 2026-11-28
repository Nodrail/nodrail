import { environmentQuery } from "@/contracts/v1/public-api";
import { getOverviewDashboard } from "@/server/modules/dashboard";
import { publicRoute } from "@/server/public-api/route";

/** Spend today, cost per surviving PR, active, stuck and stopped runs, conflicts. */
export const GET = publicRoute(
  { scope: "read", access: "read", query: environmentQuery },
  (context, call) => getOverviewDashboard(context, call.environment),
);
