import { stepsApiQuery } from "@/contracts/v1/public-api";
import { querySteps } from "@/server/modules/steps";
import { publicRoute } from "@/server/public-api/route";

export const GET = publicRoute(
  { scope: "read", access: "read", query: stepsApiQuery },
  (context, call) => {
    const { environment: _environment, ...query } = call.query;
    return querySteps(context, call.environment, query);
  },
);
