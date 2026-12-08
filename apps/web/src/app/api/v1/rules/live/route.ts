import { CONTROL_PLANE_FEATURES } from "@nodrail/sdk/protocol";
import { liveRulesQuery } from "@/contracts/v1/public-api";
import { readLiveVersion } from "@/server/modules/policies/managed";
import { publicRoute } from "@/server/public-api/route";

/**
 * The live version's revision, who published it and when, and the
 * repository project and lock it came from, if any: what `nodrail
 * plan` compares with its lock. Works for every version, including those
 * the YAML endpoint can't render. `features` says what this server reads
 * beyond `@nodrail/sdk` 0.12.0, so a publish sends only that (such as a
 * revision's webhook `notifications`).
 */
export const GET = publicRoute(
  { scope: "read", access: "read", query: liveRulesQuery },
  async (context, call) => ({
    ...(await readLiveVersion(
      context,
      call.environment,
      call.query.workspace_revision,
    )),
    features: [...CONTROL_PLANE_FEATURES],
  }),
);
