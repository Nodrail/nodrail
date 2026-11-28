import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CONTENT_SWITCHES,
  IDENTITY_SWITCHES,
  type AgentUsage,
} from "./agent-usage.ts";
import { mergeEntries } from "./settings-entries.ts";
import type { HostState } from "./state.ts";

/**
 * Claude Code's usage telemetry in its settings: the `env` entries and
 * headers helper nodrail sets, which of them are its own, and why the
 * person's own settings can't take them.
 */

/**
 * The usage telemetry `env` names and headers helper nodrail sets and may
 * take out again: those it adds, and those it set before. An entry the
 * person already had, even with the same value, stays theirs.
 */
export type UsageOwned = { env: string[]; helper: string | null };

/** The settings' `env`, or none when it isn't an object. */
const envOf = (settings: Record<string, unknown>) =>
  settings.env !== null &&
  typeof settings.env === "object" &&
  !Array.isArray(settings.env)
    ? (settings.env as Record<string, unknown>)
    : {};

/** The person's own Claude Code settings for this project, never shared. */
export const LOCAL_SETTINGS_FILE = ".claude/settings.local.json";

/**
 * The `env` of the person's local settings, which Claude Code merges over
 * the project's; none when the file isn't there or isn't JSON that Claude
 * Code could read. Read only, through a link too: nodrail never writes it.
 */
export function localEnv(root: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(join(root, LOCAL_SETTINGS_FILE), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return {};
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
      ? envOf(parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** What of the usage telemetry nodrail sets is its own: see UsageOwned. */
export function usageOwned(
  current: Record<string, unknown>,
  ours: HostState["settings"] | undefined,
  usage: AgentUsage | null,
): UsageOwned | null {
  if (!usage) return null;
  const env = envOf(current);
  const mine = new Set(ours?.env ?? []);
  const helper = current.otelHeadersHelper;
  return {
    env: Object.keys(usage.env).filter(
      (name) => !Object.hasOwn(env, name) || mine.has(name),
    ),
    helper:
      helper === undefined ||
      (ours?.otelHeadersHelper != null && helper === ours.otelHeadersHelper)
        ? usage.helper
        : null,
  };
}

/** The usage telemetry's `env` entries and headers helper, set or taken out. */
export function mergeUsage(
  value: Record<string, unknown>,
  ours: HostState["settings"] | undefined,
  usage: AgentUsage | null,
) {
  mergeEntries(value, "env", ours?.env ?? [], usage?.env ?? {});
  // Left empty by taking nodrail's entries out: it was only ours.
  if ((ours?.env ?? []).length > 0 && Object.keys(value.env ?? {}).length === 0)
    delete value.env;
  setHelper(value, ours, usage?.helper ?? null);
}

/** The headers helper nodrail sets, or took out when it no longer needs it. */
export function setHelper(
  value: Record<string, unknown>,
  ours: HostState["settings"] | undefined,
  helper: string | null,
) {
  if (helper) value.otelHeadersHelper = helper;
  else if (
    ours?.otelHeadersHelper &&
    value.otelHeadersHelper === ours.otelHeadersHelper
  )
    delete value.otelHeadersHelper;
}

/**
 * Why the person's telemetry settings can't take nodrail's, or null: an
 * `env` entry or a headers helper they set to something else. Nodrail
 * never overwrites them; content logging above all stays theirs to turn on,
 * never something nodrail turns off behind their back.
 */
export function telemetryRefusal(
  current: Record<string, unknown>,
  ours: HostState["settings"] | undefined,
  usage: AgentUsage | null,
  local: Record<string, unknown>,
) {
  if (!usage) return null;
  // The person's local settings win over the project's: content logging
  // they turned on there would go to Nodrail once its exporter points here.
  const logged = CONTENT_SWITCHES.filter(
    (name) => Object.hasOwn(local, name) && String(local[name]) !== "0",
  );
  if (logged.length > 0)
    return `${LOCAL_SETTINGS_FILE} env sets ${logged.join(", ")} to log prompt or tool content; turn it off there first`;
  // So would the account and install attributes turned back on there.
  const identified = IDENTITY_SWITCHES.filter(
    (name) => Object.hasOwn(local, name) && String(local[name]) !== "false",
  );
  if (identified.length > 0)
    return `${LOCAL_SETTINGS_FILE} env sets ${identified.join(", ")} to send account or install attributes; set it to false there first`;
  const env = envOf(current);
  const mine = new Set(ours?.env ?? []);
  const theirs = Object.entries(usage.env)
    .filter(
      ([name, wanted]) =>
        Object.hasOwn(env, name) && !mine.has(name) && env[name] !== wanted,
    )
    .map(([name]) => name);
  const content = theirs.filter((name) =>
    (CONTENT_SWITCHES as readonly string[]).includes(name),
  );
  if (content.length > 0)
    return `env sets ${content.join(", ")} to log prompt or tool content, not by nodrail`;
  if (theirs.length > 0) return `env sets ${theirs.join(", ")}, not by nodrail`;
  const helper = current.otelHeadersHelper;
  if (
    helper !== undefined &&
    helper !== usage.helper &&
    helper !== ours?.otelHeadersHelper
  )
    return `otelHeadersHelper is set to ${JSON.stringify(helper)}, not by nodrail`;
  return null;
}
