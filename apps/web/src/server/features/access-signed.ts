import { ACCESS_SIGNED_FEATURE } from "@nodrail/sdk/protocol";
import type { PendingFeature } from "./pending-feature";

export const accessSigned: PendingFeature = {
  name: ACCESS_SIGNED_FEATURE,
  served: false,
};
