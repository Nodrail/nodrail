import { outcomeInsightsQuery } from "@/contracts/v1/public-api";
import { outcomeInsights } from "@/server/modules/outcomes/reads";
import { publicRoute } from "@/server/public-api/route";

/** Merge, revert and churn rates and cost per PR, broken down one way. */
export const GET = publicRoute(
  { scope: "read", access: "read", query: outcomeInsightsQuery },
  (context, call) =>
    outcomeInsights(context, call.environment, call.query.range, call.query.by),
);
