import { LIMIT_CALLS_FEATURE } from "@nodrail/sdk/protocol";
import { usesCallLimits } from "@nodrail/sdk/yaml";
import type { NeededFeature } from "./needed-feature.ts";

export const limitCalls: NeededFeature = {
  feature: LIMIT_CALLS_FEATURE,
  needs: usesCallLimits,
  refusal: `A run limit here counts calls (count: calls) or across this machine (across: machine), which this control plane can't count: it doesn't list ${LIMIT_CALLS_FEATURE}. A hook without a control plane counts it on its machine; to publish it, upgrade the control plane once it does, or keep the limit out of the policy you publish.`,
};
