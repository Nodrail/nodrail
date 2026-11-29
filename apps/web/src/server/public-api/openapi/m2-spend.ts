import { telemetryStanding } from "@nodrail/sdk";
import { telemetryStandingQuery } from "@/contracts/v1/telemetry-budgets";
import { operation } from "./operation";

/** M2: where telemetry budgets stand, as the hook asks before work starts. */
export const spendOperations = [
  operation(
    "get",
    "/runtime/budgets/standing",
    "Read where the telemetry budgets stand for a run (measured spend and tokens, and model levers)",
    {
      auth: { runtime: "budgets:reserve" },
      query: telemetryStandingQuery,
      result: telemetryStanding,
    },
  ),
];
