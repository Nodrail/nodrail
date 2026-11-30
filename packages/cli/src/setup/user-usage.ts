import type { Env } from "../config.ts";
import { CONTENT_SWITCHES, usageWhy, type AgentUsage } from "./agent-usage.ts";
import { envOf, ownedEntries } from "./claude-usage-settings.ts";
import { mergeEntries } from "./settings-entries.ts";
import type { DesiredSettings } from "./claude-code.ts";
import type { SetupInput, SetupPlan } from "./plan.ts";
import {
  projectKey,
  readRegistry,
  readUserSettings,
  userSettingsFile,
  type FileEntry,
  type Read,
  type Registry,
  type UserUsageAction,
  type UserUsagePlan,
  type UserUsageStep,
} from "./user-settings-store.ts";

export {
  applyUserUsage,
  changesUserSettings,
  registryFile,
  relyingOn,
  relyingOnProject,
  userSettingsEnv,
  type Registry,
  type UserUsagePlan,
  type UserUsageStep,
} from "./user-settings-store.ts";
/**
 * Claude Code's usage telemetry in the person's own user settings. Claude
 * Code ignores the exporter switches (`CLAUDE_CODE_ENABLE_TELEMETRY`, the
 * `OTEL_*` exporters, endpoints and content switches) in a repository's
 * `.claude/settings.json`, so they can only go in the user settings: one
 * file for every project on the machine, outside any of them. Nodrail
 * writes there only once the person says yes, sets only its own entries in
 * `env` and `otelHeadersHelper`, and keeps everything else as it was.
 *
 * Which projects rely on those entries, which of them nodrail set, and
 * each project's answer, are kept for this person in
 * `~/.nodrail/usage-telemetry.json`, never in the project: the answer is
 * about their own settings, and a project's files may be shared.
 */

/** A user settings file, its entry, the project and the registry to come. */
type At = {
  path: string;
  entry: FileEntry | undefined;
  key: string;
  next: Registry;
};

const OUTSIDE = "outside this project: your own Claude Code settings";

type Base = Pick<UserUsageStep, "path" | "origin" | "answer">;

/** A step that writes nothing to the user settings. */
const quiet = (
  base: Base,
  action: UserUsageAction,
  why: string,
  registry: Registry,
): UserUsagePlan => ({
  step: { ...base, action, why, sending: false, value: null, read: null },
  registry,
});

/** The question unanswered: apply asks, or couldn't. */
const unanswered = (base: Base, origin: string, unasked: boolean) =>
  unasked
    ? `skipped: apply couldn't ask (no terminal, or --yes or --json); pass --usage-telemetry to send this machine's Claude Code usage to ${origin}`
    : `apply asks first, at a terminal: send this machine's Claude Code usage to ${origin}? Without a terminal it skips; --usage-telemetry or --no-usage-telemetry answers`;

/**
 * What apply does to the user settings for this project: ask first, skip,
 * leave them off, set nodrail's entries, or take them out once no project
 * here needs them. `answer` is this run's (a flag or the prompt), else the
 * one remembered; `unasked` means apply couldn't ask.
 */
export function planUserUsage(input: {
  root: string;
  home: string;
  env: Env;
  usage: AgentUsage | null;
  answer?: boolean;
  unasked?: boolean;
}): UserUsagePlan | null {
  const path = userSettingsFile(input.env, input.home);
  const key = projectKey(input.root);
  const registry = readRegistry(input.home);
  const next = structuredClone(registry);
  const { usage } = input;
  const answer = input.answer ?? registry.answers[key] ?? null;
  const entry = registry.files[path];
  const at = { path, entry, key, next };
  const used = entry?.projects.includes(key) ?? false;
  const base = { path, origin: usage?.origin ?? null, answer };
  if (!usage)
    return used
      ? leave(
          { ...at, entry: entry! },
          {
            ...base,
            why: "agent usage telemetry no longer needed by this project",
          },
        )
      : null;
  if (input.answer !== undefined) next.answers[key] = input.answer;
  if (answer === null)
    return quiet(
      base,
      input.unasked ? "skip" : "ask",
      unanswered(base, usage.origin, input.unasked === true),
      next,
    );
  if (answer) return send(at, usage, base);
  return used
    ? leave(
        { ...at, entry: entry! },
        {
          ...base,
          why: "you said no to agent usage telemetry",
        },
      )
    : quiet(
        base,
        "off",
        "agent usage telemetry off: you said no; `nodrail apply --usage-telemetry` turns it on",
        next,
      );
}

/** Why the user settings can't send this project's usage, or null. */
function sendRefusal(
  { entry, key }: At,
  usage: AgentUsage,
  read: Read,
): string | null {
  const others = (entry?.projects ?? []).filter((each) => each !== key);
  // One endpoint for every project here: the first one's stays.
  if (entry && others.length > 0 && entry.origin !== usage.origin)
    return `it already sends Claude Code usage to ${entry.origin} for ${others.length === 1 ? "another Nodrail project" : `${others.length} other Nodrail projects`} on this machine (${others.join(", ")}), and this project sends to ${usage.origin}`;
  if ("refusal" in read) return read.refusal;
  return userRefusal(read.current, entry, usage);
}

/** The user settings with nodrail's entries set, and which are its own. */
function merged(
  current: Record<string, unknown>,
  entry: FileEntry | undefined,
  usage: AgentUsage,
) {
  const owned = ownedEntries({
    env: envOf(current),
    mine: new Set(entry?.env ?? []),
    wanted: usage.env,
    helper: current.otelHeadersHelper,
    ours: { otelHeadersHelper: entry?.helper ?? null },
    wantedHelper: usage.helper,
  });
  const value = structuredClone(current);
  mergeEntries(
    value,
    "env",
    entry?.env ?? [],
    Object.fromEntries(owned.env.map((name) => [name, usage.env[name]!])),
  );
  if (owned.helper) value.otelHeadersHelper = owned.helper;
  return { value, owned };
}

/** The step and registry for a project that says yes. */
function send(at: At, usage: AgentUsage, base: Base): UserUsagePlan {
  const { path, entry, key, next } = at;
  const why = `${usageWhy(usage)}; ${OUTSIDE}`;
  const others = (entry?.projects ?? []).filter((each) => each !== key);
  const read = readUserSettings(path);
  const refusal = sendRefusal(at, usage, read);
  if (refusal !== null || "refusal" in read) {
    // Another project's entries stay theirs to rely on. When this is the
    // only one, it stays listed, so destroy still takes nodrail's out.
    if (entry && others.length > 0)
      next.files[path] = { ...entry, projects: others };
    return quiet(
      base,
      "conflict",
      `${why}; ${refusal}: left as is, so this project's usage isn't sent`,
      next,
    );
  }
  const { current } = read;
  const { value, owned } = merged(current, entry, usage);
  next.files[path] = {
    origin: usage.origin,
    env: owned.env,
    helper: owned.helper,
    projects: [...others, key],
  };
  const action =
    read.text === null
      ? "create"
      : JSON.stringify(value) === JSON.stringify(current)
        ? "keep"
        : "update";
  return {
    step: {
      ...base,
      action,
      why,
      sending: true,
      value: action === "keep" ? null : value,
      read: read.text,
    },
    registry: next,
  };
}

/**
 * Why the user settings can't take nodrail's entries, or null: an entry
 * or a headers helper the person set to something else. Nodrail never
 * overwrites them; content logging above all stays theirs.
 */
function userRefusal(
  current: Record<string, unknown>,
  entry: FileEntry | undefined,
  usage: AgentUsage,
) {
  const env = envOf(current);
  const mine = new Set(entry?.env ?? []);
  const theirs = Object.entries(usage.env)
    .filter(
      ([name, wanted]) =>
        Object.hasOwn(env, name) &&
        !mine.has(name) &&
        String(env[name]) !== wanted,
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
    helper !== entry?.helper
  )
    return `otelHeadersHelper is set to ${JSON.stringify(helper)}, not by nodrail`;
  return null;
}

/**
 * This project leaves the user settings: nodrail's entries stay while
 * another project here still relies on them, else they are taken out.
 */
function leave(
  { path, entry, key, next }: At & { entry: FileEntry },
  base: Base & { why: string },
): UserUsagePlan {
  const others = entry.projects.filter((each) => each !== key);
  const step = { ...base, sending: false, value: null, read: null };
  if (others.length > 0) {
    next.files[path] = { ...entry, projects: others };
    return {
      step: {
        ...step,
        action: "keep",
        why: `${base.why}; kept: ${others.length === 1 ? "another Nodrail project on this machine still sends" : `${others.length} other Nodrail projects on this machine still send`} through it (${others.join(", ")})`,
      },
      registry: next,
    };
  }
  delete next.files[path];
  const read = readUserSettings(path);
  if ("refusal" in read)
    return {
      step: {
        ...step,
        action: "conflict",
        why: `${base.why}; can't take nodrail's entries out: ${read.refusal}. Remove them yourself`,
      },
      registry: next,
    };
  if (read.text === null)
    return {
      step: { ...step, action: "keep", why: `${base.why}; nothing left` },
      registry: next,
    };
  const value = structuredClone(read.current);
  mergeEntries(value, "env", entry.env, {});
  // Left empty by taking nodrail's entries out: it was only ours.
  if (
    entry.env.length > 0 &&
    Object.keys(envOf(value)).length === 0 &&
    value.env !== undefined
  )
    delete value.env;
  if (entry.helper !== null && value.otelHeadersHelper === entry.helper)
    delete value.otelHeadersHelper;
  const action =
    JSON.stringify(value) === JSON.stringify(read.current)
      ? "keep"
      : Object.keys(value).length === 0
        ? "remove"
        : "update";
  return {
    step: {
      ...step,
      action,
      why:
        action === "keep"
          ? `${base.why}; nothing of nodrail's left`
          : `${base.why}; nodrail's entries out, yours kept; ${OUTSIDE}`,
      value: action === "update" ? value : null,
      read: read.text,
    },
    registry: next,
  };
}

/**
 * What destroy does to the user settings: the project leaves each file it
 * relies on, and its answer is forgotten, so the next apply asks again.
 */
export function planUserUsageUndo(input: { root: string; home: string }): {
  steps: UserUsageStep[];
  registry: Registry | null;
} {
  const registry = readRegistry(input.home);
  const key = projectKey(input.root);
  const next = structuredClone(registry);
  const steps: UserUsageStep[] = [];
  for (const [path, entry] of Object.entries(registry.files))
    if (entry.projects.includes(key))
      steps.push(
        leave(
          { path, entry, key, next },
          {
            path,
            origin: entry.origin,
            answer: null,
            why: "agent usage telemetry",
          },
        ).step,
      );
  const answered = Object.hasOwn(registry.answers, key);
  delete next.answers[key];
  return {
    steps,
    registry: steps.length > 0 || answered ? next : null,
  };
}

/**
 * Claude Code's user settings step, and the project's settings with the
 * project named on its usage only when that usage goes out.
 */
export function claudeUsageSettings(
  input: Pick<
    SetupInput,
    "root" | "home" | "env" | "usageTelemetry" | "usageUnasked"
  >,
  settings: DesiredSettings | null,
) {
  const userUsage = settings
    ? planUserUsage({
        ...input,
        usage: settings.telemetry,
        answer: input.usageTelemetry,
        unasked: input.usageUnasked,
      })
    : null;
  return {
    userUsage,
    settings: settings && {
      ...settings,
      telemetry: userUsage?.step.sending ? settings.telemetry : null,
    },
  };
}

/** The user settings step as `--json` gives it. */
export const userSettingsOf = (plan: SetupPlan) => {
  const step = plan.userUsage?.step;
  return step
    ? {
        path: step.path,
        action: step.action,
        why: step.why,
        origin: step.origin,
        answer: step.answer,
        sending: step.sending,
      }
    : null;
};
