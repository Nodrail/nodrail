import { CONTROL_PLANE_FEATURES } from "@nodrail/sdk/protocol";
import { runtimeRoute } from "@/server/runtime-api";

/**
 * What this server reads beyond what every server since `@nodrail/sdk`
 * 0.12.0 reads, so a hook sends each request in a form it reads. The same
 * scopes as recording a step; changes nothing.
 */
export const GET = runtimeRoute(
  ["decisions:write", "actions:submit"],
  async () => ({ features: [...CONTROL_PLANE_FEATURES] }),
);
