import { decodeLogs } from "@nodrail/sdk";
import { allowedLogs } from "@/server/modules/usage/allowlist";
import { usageRoute } from "@/server/modules/usage/receive";

/**
 * OTLP/HTTP logs from the agents themselves: Claude Code's `api_request`
 * events and Codex's completed responses, with a machine credential
 * (`ndr_…`, telemetry:write) or a reporting token (`ndp_…`,
 * inventory:write). Every other event, prompts and tool content among
 * them, is dropped unread.
 */
export const POST = usageRoute({
  signal: "logRecords",
  decode: decodeLogs,
  allowed: allowedLogs,
  received: (exports) =>
    exports.reduce((sum, each) => sum + each.records.length, 0),
});
