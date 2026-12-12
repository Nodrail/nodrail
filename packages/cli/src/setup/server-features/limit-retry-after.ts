import { LIMIT_RETRY_AFTER_FEATURE } from "@nodrail/sdk/protocol";
import { usesSharedWait } from "@nodrail/sdk/yaml";
import type { NeededFeature } from "./needed-feature.ts";

export const limitRetryAfter: NeededFeature = {
  feature: LIMIT_RETRY_AFTER_FEATURE,
  needs: usesSharedWait,
  refusal: `A run limit here waits for a slot the control plane counts (wait), which this one can't say when to ask for again: it doesn't list ${LIMIT_RETRY_AFTER_FEATURE}. To publish it, upgrade the control plane once it does, or take wait off the limit.`,
};
