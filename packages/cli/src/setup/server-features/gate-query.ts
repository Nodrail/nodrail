import { GATE_QUERY_FEATURE } from "@nodrail/sdk/protocol";
import { readsQueries } from "@nodrail/sdk/yaml";
import type { NeededFeature } from "./needed-feature.ts";

export const gateQuery: NeededFeature = {
  feature: GATE_QUERY_FEATURE,
  needs: readsQueries,
  refusal: `A gate here requires a saved query (requires[].query), which this control plane can't decide: it doesn't list ${GATE_QUERY_FEATURE}. Each machine's hook decides it from its own run ledger; to publish it, upgrade the control plane once it does, or keep the gate out of the policy you publish.`,
};
