import { scorecardQuery } from "@/contracts/v1/public-api";
import { getScorecard } from "@/server/modules/reports/scorecard";
import { publicRoute } from "@/server/public-api/route";

export const GET = publicRoute(
  { scope: "read", access: "read", query: scorecardQuery },
  (context, call) => getScorecard(context, call.environment, call.query),
);
