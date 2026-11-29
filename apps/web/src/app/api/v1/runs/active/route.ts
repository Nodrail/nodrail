import { activeRunsQuery } from "@/contracts/v1/coordination";
import { listActiveRuns } from "@/server/modules/coordination";
import { publicRoute } from "@/server/public-api/route";

export const GET = publicRoute(
  { scope: "read", access: "read", query: activeRunsQuery },
  (context, call) => listActiveRuns(context, call.environment, call.query),
);
