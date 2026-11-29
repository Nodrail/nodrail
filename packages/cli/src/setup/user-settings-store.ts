import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import {
  readSecretFile,
  removeSecretFile,
  writeSecretFile,
} from "@nodrail/sdk/command-line";
import type { Env } from "../config.ts";
import { CliError } from "../io.ts";
import { envOf } from "./claude-usage-settings.ts";

/**
 * Claude Code's user settings file and what nodrail keeps about it for
 * this person, read and written: see user-usage.ts for what goes in them.
 */
/** Claude Code's user settings: `$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`. */
export const userSettingsFile = (env: Env, home: string) =>
  env.CLAUDE_CONFIG_DIR
    ? join(resolve(env.CLAUDE_CONFIG_DIR), "settings.json")
    : join(home, ".claude", "settings.json");

/** Where nodrail keeps what it set in user settings, for this person. */
export const registryFile = (home: string) =>
  join(home, ".nodrail", "usage-telemetry.json");

const fileShape = z
  .object({
    /** The Nodrail the entries send to. */
    origin: z.string(),
    /** The `env` names nodrail added there; an entry the person had stays theirs. */
    env: z.array(z.string()),
    /** The `otelHeadersHelper` nodrail set there, or null when it was the person's. */
    helper: z.string().nullable(),
    /** The projects whose usage goes out through it, by real path. */
    projects: z.array(z.string()),
  })
  .strict();
const registryShape = z
  .object({
    version: z.literal(1),
    /** Each user settings file nodrail set usage telemetry in, by path. */
    files: z.record(z.string(), fileShape),
    /** The person's answer for each project, by real path. */
    answers: z.record(z.string(), z.boolean()),
  })
  .strict();
export type Registry = z.infer<typeof registryShape>;
export type FileEntry = z.infer<typeof fileShape>;

const empty = (): Registry => ({ version: 1, files: {}, answers: {} });

export function readRegistry(home: string): Registry {
  const path = registryFile(home);
  const text = readSecretFile(path);
  if (text === null) return empty();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  const parsed = registryShape.safeParse(value);
  if (!parsed.success)
    throw new CliError(
      `${path} is damaged. Remove it to let nodrail ask again; nodrail then takes none of the usage telemetry entries in your Claude Code user settings for its own.`,
    );
  return parsed.data;
}

function writeRegistry(home: string, registry: Registry) {
  const path = registryFile(home);
  if (
    Object.keys(registry.files).length === 0 &&
    Object.keys(registry.answers).length === 0
  )
    removeSecretFile(path);
  else writeSecretFile(path, `${JSON.stringify(registry, null, 2)}\n`);
}

/** A project as the registry names it: its real path. */
export function projectKey(root: string) {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

export type UserUsageAction =
  "create" | "update" | "keep" | "remove" | "conflict" | "ask" | "skip" | "off";

/** What apply or destroy does to Claude Code's user settings. */
export type UserUsageStep = {
  /** The user settings file. */
  path: string;
  /** Where the project's usage would go. */
  origin: string | null;
  action: UserUsageAction;
  why: string;
  /** The answer this goes by; null when nobody answered. */
  answer: boolean | null;
  /** Whether the project's usage goes out through the user settings once done. */
  sending: boolean;
  /** The settings as written, for create and update. */
  value: Record<string, unknown> | null;
  /** The bytes read, to leave alone a file changed meanwhile. */
  read: string | null;
};

export type UserUsagePlan = {
  step: UserUsageStep;
  /** The registry once done. */
  registry: Registry;
};

/** Whether the step changes the user settings file. */
export const changesUserSettings = (step: UserUsageStep | null | undefined) =>
  step?.action === "create" ||
  step?.action === "update" ||
  step?.action === "remove";

export type Read =
  | { text: string | null; current: Record<string, unknown> }
  | { refusal: string };

const LINK = "the file is a link, which writing would replace";
const NOT_OBJECT = "it isn't a JSON object";

/** What opening the settings without following a link gives: a file, none, or a refusal. */
function openSettings(path: string): number | Read {
  try {
    return openSync(
      path,
      constants.O_RDONLY |
        (constants.O_NONBLOCK ?? 0) |
        (constants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { text: null, current: {} };
    if (code === "ELOOP") return { refusal: LINK };
    if (code === "EISDIR" || code === "EPERM" || code === "EACCES")
      return { refusal: NOT_OBJECT };
    throw error;
  }
}

/** The open file's text, if it is the regular file the name points at. */
function readOpened(fd: number, path: string): string | { refusal: string } {
  const opened = fstatSync(fd, { bigint: true });
  const named = constants.O_NOFOLLOW
    ? opened
    : lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!named || named.isSymbolicLink()) return { refusal: LINK };
  if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino)
    return { refusal: NOT_OBJECT };
  return readFileSync(fd, "utf8");
}

/**
 * The user settings as they are, or why nodrail can't edit them. Read from
 * one open file, never a name checked and then opened again: the link check
 * is the open itself (O_NOFOLLOW), and on Windows, which has none, the open
 * file must be the very one the name points at.
 */
export function readUserSettings(path: string): Read {
  const fd = openSettings(path);
  if (typeof fd !== "number") return fd;
  let text: string | { refusal: string };
  try {
    text = readOpened(fd, path);
  } finally {
    closeSync(fd);
  }
  if (typeof text !== "string") return text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("not an object");
    return { text, current: parsed as Record<string, unknown> };
  } catch {
    return { refusal: NOT_OBJECT };
  }
}

/** The file's indentation and final newline, to write it back the same way. */
function layoutOf(text: string | null) {
  if (text === null) return { indent: 2 as string | number, newline: true };
  const indent = /\n([ \t]+)"/.exec(text)?.[1];
  return {
    indent: text.includes("\n") ? (indent ?? 2) : 0,
    newline: text.endsWith("\n"),
  };
}

/**
 * The user settings written as the step says, keeping the file's mode and
 * layout: written to a new file beside it, then renamed over it. A file
 * changed since the plan read it is left alone, and named.
 */
function writeUserSettings(step: UserUsageStep): string | null {
  if (!changesUserSettings(step)) return null;
  const now = readUserSettings(step.path);
  const text = "refusal" in now ? undefined : now.text;
  if (text !== step.read)
    return `${step.path} changed since the plan read it; left as is. Run nodrail apply again.`;
  if (step.action === "remove") {
    rmSync(step.path, { force: true });
    return null;
  }
  const { indent, newline } = layoutOf(step.read);
  const contents = `${JSON.stringify(step.value, null, indent || undefined)}${newline ? "\n" : ""}`;
  const folder = dirname(step.path);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const mode =
    (lstatSync(step.path, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o7777;
  const temporary = `${step.path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, "wx", mode);
    try {
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, step.path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return null;
}

/**
 * Makes the user settings steps, then records the registry. A file left
 * alone because it changed keeps its registry entry as it was. Returns what
 * was left alone, for the person.
 */
export function applyUserUsage(
  home: string,
  steps: UserUsageStep[],
  registry: Registry | null,
): string[] {
  if (registry === null) return [];
  const before = readRegistry(home);
  const left: string[] = [];
  const next = structuredClone(registry);
  for (const step of steps) {
    const problem = writeUserSettings(step);
    if (problem === null) continue;
    left.push(problem);
    if (before.files[step.path])
      next.files[step.path] = before.files[step.path]!;
    else delete next.files[step.path];
  }
  writeRegistry(home, next);
  return left;
}

/**
 * The user settings file and origin that `root`'s usage goes out through,
 * when the project relies on one; null otherwise.
 */
export function relyingOn(home: string, root: string) {
  let registry: Registry;
  try {
    registry = readRegistry(home);
  } catch {
    return [];
  }
  const key = projectKey(root);
  return Object.entries(registry.files)
    .filter(([, entry]) => entry.projects.includes(key))
    .map(([path, entry]) => ({ path, origin: entry.origin }));
}

/** The project id a folder's nodrail.yaml names, or null. */
function manifestId(folder: string) {
  try {
    const value = parse(readFileSync(join(folder, "nodrail.yaml"), "utf8")) as {
      id?: unknown;
    } | null;
    return typeof value?.id === "string" && value.id !== "" ? value.id : null;
  } catch {
    return null;
  }
}

/**
 * The same, for a folder whose own path nobody answered for: a git worktree
 * or a second checkout of a project that relies on a user settings file is
 * the same project, by the id its nodrail.yaml names, so its usage goes out
 * through the same file. The caller still checks the Nodrail it sends to.
 */
export function relyingOnProject(home: string, root: string) {
  const own = relyingOn(home, root);
  if (own.length > 0) return own;
  const id = manifestId(root);
  if (!id) return [];
  let registry: Registry;
  try {
    registry = readRegistry(home);
  } catch {
    return [];
  }
  // A no said for this folder itself stands.
  if (registry.answers[projectKey(root)] === false) return [];
  return Object.entries(registry.files)
    .filter(([, entry]) =>
      entry.projects.some((project) => manifestId(project) === id),
    )
    .map(([path, entry]) => ({ path, origin: entry.origin }));
}

/** The `env` of a user settings file, read only; none when it doesn't read. */
export function userSettingsEnv(path: string): Record<string, unknown> {
  const read = readUserSettings(path);
  return "refusal" in read ? {} : envOf(read.current);
}
