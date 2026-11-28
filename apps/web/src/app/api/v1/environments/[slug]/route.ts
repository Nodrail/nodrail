import { noInput } from "@/contracts/v1/management";
import {
  environmentSettings,
  updateEnvironmentSettings,
} from "@/server/modules/coordination";
import { publicRoute } from "@/server/public-api/route";

export const GET = publicRoute<{ slug: string }>(
  { scope: "read", access: "read", query: noInput },
  (context, call) => environmentSettings(context, call.params.slug),
);

export const PATCH = publicRoute<{ slug: string }>(
  { scope: "workspace:settings", access: "write", query: noInput },
  (context, call) =>
    updateEnvironmentSettings(context, call.params.slug, call.body),
);
