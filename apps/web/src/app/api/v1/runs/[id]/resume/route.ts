import { environmentQuery } from "@/contracts/v1/public-api";
import { resumeRun } from "@/server/modules/stops";
import { publicRoute } from "@/server/public-api/route";

export const PATCH = publicRoute<{ id: string }>(
  { scope: "agents:manage", access: "write", query: environmentQuery },
  (context, call) =>
    resumeRun(context, call.environment, call.params.id, call.body),
);
