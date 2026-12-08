import { insightsQuery } from "@/contracts/v1/public-api";
import { jobInsights } from "@/server/modules/job-runs/reads";
import { publicRoute } from "@/server/public-api/route";

/** Each declared job's attempts in the window, by how they ended. */
export const GET = publicRoute(
  { scope: "read", access: "read", query: insightsQuery },
  (context, call) => jobInsights(context, call.environment, call.query.days),
);
