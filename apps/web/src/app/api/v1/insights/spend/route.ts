import { spendQuery } from "@/contracts/v1/public-api";
import { spendBreakdown } from "@/server/modules/usage/reads";
import { publicRoute } from "@/server/public-api/route";

/** Measured spend by model, person, project or agent, for one window. */
export const GET = publicRoute(
  { scope: "read", access: "read", query: spendQuery },
  (context, call) =>
    spendBreakdown(context, call.environment, call.query.range, call.query.by),
);
