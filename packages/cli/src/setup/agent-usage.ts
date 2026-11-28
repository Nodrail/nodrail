import type { ProjectSetup } from "@nodrail/sdk/yaml";
import { connectUrl } from "./connect.ts";
import { launchShell } from "./launcher.ts";

/**
 * The agents' own usage telemetry, as `nodrail apply` sets it up for Claude
 * Code: its metrics and events go to the Nodrail the project is connected
 * to, or reports to, so runs show their measured cost. Values only: the
 * credential comes from `nodrail otel-headers` when Claude Code asks, and
 * never sits in a file. Prompts, responses and tool content stay off.
 */

/** Where local reporting sends traces, when it is a Nodrail that takes usage. */
export const TRACES_PATH = "/api/v1/otlp/v1/traces";

export type AgentUsage = {
  /** Where the usage goes: the Nodrail's origin. */
  origin: string;
  /** Claude Code's `env` entries, by name. */
  env: Record<string, string>;
  /** Claude Code's `otelHeadersHelper`. */
  helper: string;
};

/** Content logging Claude Code has; each stays off, whatever else is set. */
export const CONTENT_SWITCHES = [
  "OTEL_LOG_USER_PROMPTS",
  "OTEL_LOG_TOOL_DETAILS",
  "OTEL_LOG_TOOL_CONTENT",
  "OTEL_LOG_ASSISTANT_RESPONSES",
  "OTEL_LOG_RAW_API_BODIES",
] as const;

/**
 * Identifying attributes Claude Code can put on every metric and event;
 * each is set to `false`. `OTEL_METRICS_INCLUDE_ACCOUNT_UUID` is on unless
 * turned off. Claude Code still sends `user.email`, `organization.id` and
 * `terminal.type` with no switch to stop them; Nodrail drops them on arrival.
 */
export const IDENTITY_SWITCHES = [
  "OTEL_METRICS_INCLUDE_ACCOUNT_UUID",
  "OTEL_METRICS_INCLUDE_VERSION",
  "OTEL_METRICS_INCLUDE_ENTRYPOINT",
  "OTEL_METRICS_INCLUDE_REPOSITORY",
] as const;

/** The step's words in the plan. */
export const usageWhy = (usage: AgentUsage) =>
  `agent usage telemetry → ${usage.origin} (metrics, logs; no prompts or tool content)`;

export const CODEX_USAGE_NOTE =
  "Codex usage telemetry: not set up (its exporter needs a static credential in a file).";

/** The Nodrail the project sends to, its environment and project, or null. */
function destination(setup: Pick<ProjectSetup, "connect" | "telemetry">) {
  if (setup.connect?.decide === "cloud")
    return {
      origin: connectUrl(setup.connect),
      environment: setup.connect.environment ?? null,
    };
  const traces = setup.telemetry?.traces;
  if (!traces?.bearer || !URL.canParse(traces.endpoint)) return null;
  const url = new URL(traces.endpoint);
  if (url.pathname !== TRACES_PATH) return null;
  return {
    origin: url.origin,
    environment: url.searchParams.get("environment"),
  };
}

/**
 * What Claude Code's settings get, or null: telemetry is on when the
 * project is connected or reports to a Nodrail, unless nodrail.yaml says
 * `telemetry: { agent_usage: false }`. `root` is the project folder as the
 * helper's command line names it.
 */
export function agentUsage(
  setup: Pick<ProjectSetup, "connect" | "telemetry" | "id">,
  root: string,
): AgentUsage | null {
  if (setup.telemetry?.agent_usage === false) return null;
  const to = destination(setup);
  if (!to) return null;
  const resource = [
    ...(setup.id ? [`nodrail.project.id=${setup.id}`] : []),
    ...(to.environment ? [`nodrail.environment=${to.environment}`] : []),
  ].join(",");
  return {
    origin: to.origin,
    env: {
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_METRICS_EXPORTER: "otlp",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
      OTEL_EXPORTER_OTLP_ENDPOINT: `${to.origin}/api/v1/otlp`,
      OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "delta",
      OTEL_METRICS_INCLUDE_SESSION_ID: "true",
      ...Object.fromEntries(IDENTITY_SWITCHES.map((name) => [name, "false"])),
      ...(resource ? { OTEL_RESOURCE_ATTRIBUTES: resource } : {}),
      ...Object.fromEntries(CONTENT_SWITCHES.map((name) => [name, "0"])),
    },
    helper: `${launchShell} otel-headers ${root}`,
  };
}
