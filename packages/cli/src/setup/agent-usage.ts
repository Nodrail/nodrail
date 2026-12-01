import type { ProjectSetup } from "@nodrail/sdk/yaml";
import { connectUrl } from "./connect.ts";
import { launchShell } from "./launcher.ts";

/**
 * The agents' own usage telemetry, as `nodrail apply` sets it up for Claude
 * Code: its metrics and events go to the Nodrail the project is connected
 * to, or reports to, so runs show their measured cost. Values only: the
 * credential comes from `nodrail otel-headers` when Claude Code asks, and
 * never sits in a file. Prompts, responses and tool content stay off.
 *
 * Claude Code ignores the exporter switches in a repository's settings, so
 * they go in the person's own user settings, and only once they say yes
 * (user-usage.ts). What names the project stays in its own settings.
 */

/** Where local reporting sends traces, when it is a Nodrail that takes usage. */
export const TRACES_PATH = "/api/v1/otlp/v1/traces";

export type AgentUsage = {
  /** Where the usage goes: the Nodrail's origin. */
  origin: string;
  /**
   * The user settings' `env` entries, by name: the same for every project
   * on the machine, since one file serves them all.
   */
  env: Record<string, string>;
  /**
   * The user settings' `otelHeadersHelper`: it finds the project from the
   * folder Claude Code runs in, so it names none.
   */
  helper: string;
  /**
   * The project's own `.claude/settings.json` `env`: what names this
   * project's usage, which Claude Code takes from a repository's settings.
   */
  projectEnv: Record<string, string>;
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
export const usageWhy = (usage: Pick<AgentUsage, "origin">) =>
  `agent usage telemetry → ${usage.origin} (metrics, logs; no prompts or tool content)`;

/** The endpoint Claude Code exports to, for a Nodrail's origin. */
export const usageEndpoint = (origin: string) => `${origin}/api/v1/otlp`;

/**
 * Codex reads `[otel]` only from the person's own config, never a project's
 * (`PROJECT_LOCAL_CONFIG_DENYLIST` in codex-rs/config/src/loader/mod.rs,
 * 0.172.0), and its records carry the person's email and account ids, so
 * apply leaves it to them.
 */
export const CODEX_USAGE_NOTE =
  "Codex usage telemetry: not set up (Codex reads [otel] only from your own ~/.codex/config.toml, not the project's).";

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
 * What Claude Code's settings would get, or null: telemetry is wanted when
 * the project is connected or reports to a Nodrail, unless nodrail.yaml says
 * `telemetry: { agent_usage: false }`. Whether it is set up is the person's
 * answer (user-usage.ts).
 */
export function agentUsage(
  setup: Pick<ProjectSetup, "connect" | "telemetry" | "id">,
): AgentUsage | null {
  if (setup.telemetry?.agent_usage === false) return null;
  const to = destination(setup);
  if (!to) return null;
  const resource = [
    ...(setup.id ? [`nodrail.project.id=${setup.id}`] : []),
    ...(to.environment ? [`nodrail.environment=${to.environment}`] : []),
  ].join(",");
  const origin = new URL(to.origin).origin;
  return {
    origin,
    env: {
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_METRICS_EXPORTER: "otlp",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
      OTEL_EXPORTER_OTLP_ENDPOINT: usageEndpoint(origin),
      OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "delta",
      OTEL_METRICS_INCLUDE_SESSION_ID: "true",
      ...Object.fromEntries(IDENTITY_SWITCHES.map((name) => [name, "false"])),
      ...Object.fromEntries(CONTENT_SWITCHES.map((name) => [name, "0"])),
    },
    helper: `${launchShell} otel-headers`,
    projectEnv: resource ? { OTEL_RESOURCE_ATTRIBUTES: resource } : {},
  };
}
