import { decodeMetrics } from "@nodrail/sdk";
import { allowedMetrics } from "@/server/modules/usage/allowlist";
import { usageRoute } from "@/server/modules/usage/receive";

/**
 * OTLP/HTTP metrics from the agents themselves (Claude Code's cost and
 * token counters), with a machine credential (`ndr_…`, telemetry:write)
 * or a reporting token (`ndp_…`, inventory:write). Only the counters
 * Nodrail measures usage with are kept; the rest is dropped.
 */
export const POST = usageRoute({
  signal: "dataPoints",
  decode: decodeMetrics,
  allowed: allowedMetrics,
  received: (exports) =>
    exports.reduce((sum, each) => sum + each.points.length, 0),
});
