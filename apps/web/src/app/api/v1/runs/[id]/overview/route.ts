import { environmentQuery } from "@/contracts/v1/public-api";
import { getRunOverview } from "@/server/modules/dashboard";
import { publicRoute } from "@/server/public-api/route";

/** Everything one run page shows but its timeline. */
export const GET = publicRoute<{ id: string }>(
  { scope: "read", access: "read", query: environmentQuery },
  (context, call) => getRunOverview(context, call.environment, call.params.id),
);
