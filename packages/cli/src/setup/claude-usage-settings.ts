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
 * Claude Code's usage telemetry in the project's settings: the `env`
 * entries that name the project, which of them are nodrail's own, and why
 * the project's or the person's local settings can't take them. The
 * exporter itself is in the person's user settings (user-usage.ts): Claude
 * Code ignores it in a repository's.
 */

/**
 * The usage telemetry `env` names and headers helper nodrail sets and may
 * take out again: those it adds, and those it set before. An entry the
 * person already had, even with the same value, stays theirs.
 */
export type UsageOwned = { env: string[]; helper: string | null };

/** The settings' `env`, or none when it isn't an object. */
export const envOf = (settings: Record<string, unknown>) =>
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
  return ownedEntries({
    env,
    mine,
    wanted: usage.projectEnv,
    helper,
    ours,
    wantedHelper: null,
  });
}

/**
 * The entries of `wanted` that are nodrail's: those it adds, and those it
 * set before. And the helper, when it sets one that nobody else did.
 */
export function ownedEntries({
  env,
  mine,
  wanted,
  helper,
  ours,
  wantedHelper,
}: {
  env: Record<string, unknown>;
  mine: ReadonlySet<string>;
  wanted: Record<string, string>;
  helper: unknown;
  ours: { otelHeadersHelper?: string | null } | undefined;
  wantedHelper: string | null;
}): UsageOwned {
  return {
    env: Object.keys(wanted).filter(
      (name) => !Object.hasOwn(env, name) || mine.has(name),
    ),
    helper:
      wantedHelper !== null &&
      (helper === undefined ||
        (ours?.otelHeadersHelper != null && helper === ours.otelHeadersHelper))
        ? wantedHelper
        : null,
  };
}

/**
 * The project's usage telemetry `env` entries set or taken out. What an
 * earlier nodrail set here, the exporter and a headers helper among it,
 * goes: Claude Code ignores those in a repository's settings, and they now
 * live in the person's user settings.
 */
export function mergeUsage(
  value: Record<string, unknown>,
  ours: HostState["settings"] | undefined,
  usage: AgentUsage | null,
) {
  mergeEntries(value, "env", ours?.env ?? [], usage?.projectEnv ?? {});
  // Left empty by taking nodrail's entries out: it was only ours.
  if ((ours?.env ?? []).length > 0 && Object.keys(value.env ?? {}).length === 0)
    delete value.env;
  setHelper(value, ours, null);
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
 * Why the project's settings can't take nodrail's, or null: content logging
 * or identifying attributes switched on in the project's or the person's
 * local settings, which would then leave for Nodrail; an entry nodrail sets
 * here that someone else set to something else; or a headers helper of
 * someone else's, which Claude Code would run over the person's own.
 * Nodrail never overwrites them; content logging above all stays theirs to
 * turn on, never something nodrail turns off behind their back.
 */
export function telemetryRefusal(
  current: Record<string, unknown>,
  ours: HostState["settings"] | undefined,
  usage: AgentUsage | null,
  local: Record<string, unknown>,
) {
  if (!usage) return null;
  // The person's local settings win over the project's and their own:
  // content logging turned on there would go to Nodrail. (Claude Code
  // ignores it there on recent versions; it is refused all the same.)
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
  const theirs = (name: string, off: string) =>
    Object.hasOwn(env, name) && !mine.has(name) && String(env[name]) !== off;
  const content = CONTENT_SWITCHES.filter((name) => theirs(name, "0"));
  if (content.length > 0)
    return `env sets ${content.join(", ")} to log prompt or tool content, not by nodrail`;
  const switched = [
    ...IDENTITY_SWITCHES.filter((name) => theirs(name, "false")),
    ...Object.entries(usage.projectEnv)
      .filter(([name, wanted]) => theirs(name, wanted))
      .map(([name]) => name),
  ];
  if (switched.length > 0)
    return `env sets ${switched.join(", ")}, not by nodrail`;
  const helper = current.otelHeadersHelper;
  if (helper !== undefined && helper !== ours?.otelHeadersHelper)
    return `otelHeadersHelper is set to ${JSON.stringify(helper)}, not by nodrail`;
  return null;
}
