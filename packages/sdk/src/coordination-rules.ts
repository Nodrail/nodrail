// Run limits and path locks (engine level 6, document version 5): how many
// runs may be active at once, and which repository paths only one active
// run may change. Both are enforced with a control-plane connection, which
// sees every run; the hook matches path globs locally and sends only rule
// ids and path digests. A run limit per declared key is also kept without
// one, by lease files on this machine (key-leases.ts). No Node modules:
// browsers bundle this.
import { z } from "zod";
import { KEY_REFERENCE, keyReferenced } from "./keys.ts";
import { expandBraces, globSegment } from "./secrets.ts";

/** The engine level a file asks for to use run limits or path locks. */
export const COORDINATION_ENGINE_LEVEL = 6;

const key = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);
const name = z.string().trim().min(1).max(120);

/**
 * Where a run limit counts active runs: the enrolled project, the
 * environment, or, written `key.<name>`, one value of a declared key (its
 * live sessions, whatever their branch).
 */
export const runLimitScopes = ["project", "environment"] as const;
/** One of `runLimitScopes`, or `key.<name>` (checked by `runLimitScope`). */
export type RunLimitScope = string;

/** A limit's `across`: a built-in scope, or `key.<name>`. */
export const runLimitScope = z.union([
  z.enum(runLimitScopes),
  z
    .string()
    .regex(KEY_REFERENCE, "across is project, environment or key.<name>"),
]);

/** The key a limit counts sessions by, or null for a project or environment. */
export const limitKey = (limit: { across: string }) =>
  keyReferenced(limit.across);

/** What a full run limit does: deny the call (the default), or let it through with a warning. */
export const runLimitModes = ["deny", "warn"] as const;
export type RunLimitMode = (typeof runLimitModes)[number];

/** A declared brief field that can partition a project or environment limit. */
export const runLimitGroupBy = z
  .object({
    brief: z.string().trim().min(1).max(120),
    missing: z.enum(["deny", "skip"]),
  })
  .strict();
export type RunLimitGroupBy = z.infer<typeof runLimitGroupBy>;

/** Most runs a limit allows at once. */
export const MAX_ACTIVE_RUNS = 1000;

/**
 * How long a session holds its place after its last sign of life: the
 * control plane's active lease, and the local lease of a run limit per key.
 */
export const ACTIVE_LEASE_SECONDS = 600;

export const runLimit = z
  .object({
    id: key,
    name,
    max: z.number().int().min(1).max(MAX_ACTIVE_RUNS),
    across: runLimitScope,
    /** Set only to warn: a limit without it denies. */
    mode: z.literal("warn").optional(),
    /** Per key only: a run with no value for the key is refused too. */
    require_key: z.literal(true).optional(),
    /** Partition a project or environment limit by a validated brief field. */
    group_by: runLimitGroupBy.optional(),
  })
  .strict()
  .refine((limit) => !limit.require_key || limitKey(limit) !== null, {
    message: "require_key is for a run limit across: key.<name>",
  })
  .refine((limit) => !limit.group_by || limitKey(limit) === null, {
    message:
      "group_by selects a brief field within a project or environment limit",
  });
export type RunLimit = z.infer<typeof runLimit>;

/** Globs one path lock may hold. */
export const MAX_LOCK_GLOBS = 20;

/**
 * A repository-relative POSIX glob: no leading `/`, no `\`, no `.` or `..`
 * segment, so it can only ever name paths inside the repository.
 */
export const repositoryGlob = z
  .string()
  .min(1)
  .max(500)
  .refine(
    (glob) =>
      !glob.startsWith("/") &&
      !glob.includes("\\") &&
      !glob
        .split("/")
        .some((part) => part === "" || part === "." || part === ".."),
    { message: "A path glob is repository-relative, such as src/db/**" },
  );

export const pathLock = z
  .object({
    id: key,
    name,
    globs: z.array(repositoryGlob).min(1).max(MAX_LOCK_GLOBS),
  })
  .strict();
export type PathLock = z.infer<typeof pathLock>;

/** One glob segment by segment: `**` spans any number of folders. */
function matchesParts(pattern: string[], names: string[]) {
  let row = names.map(() => false).concat(false);
  row[0] = true;
  for (const segment of pattern) {
    if (segment === "**") {
      for (let depth = 1; depth <= names.length; depth += 1)
        row[depth] ||= row[depth - 1]!;
      continue;
    }
    const matches = globSegment(segment, false);
    row = [false, ...names.map((part, at) => row[at]! && matches(part))];
  }
  return row[names.length]!;
}

/**
 * Whether a repository-relative POSIX path matches a lock's glob, with the
 * same segment wildcards (`*`, `?`, `[...]`) and braces as protected-path
 * globs, and `**` for any depth. Case is kept: repositories are.
 */
export function globMatches(glob: string, path: string) {
  const names = path.split("/").filter(Boolean);
  if (!names.length) return false;
  const alternatives = expandBraces(glob) ?? [glob];
  return alternatives.some((alternative) =>
    matchesParts(alternative.split("/").filter(Boolean), names),
  );
}

/** The path locks whose globs match any of these repository-relative paths. */
export const locksFor = (
  locks: readonly PathLock[],
  paths: readonly string[],
) =>
  locks.filter((lock) =>
    lock.globs.some((glob) => paths.some((path) => globMatches(glob, path))),
  );

/**
 * The Claude Code events that are only a session's heartbeat, for a
 * connected project: each keeps the session active (and its run's slot and
 * locks held), and none is a tool call, so a session that only talks, or
 * waits, is seen idle. Never a decision: the hook answers them quietly.
 */
export const SESSION_HEARTBEAT_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "Notification",
  "Stop",
  "SessionEnd",
] as const;
export type SessionHeartbeatEvent = (typeof SESSION_HEARTBEAT_EVENTS)[number];

/** Why a run limit or path lock can't be enforced without a control plane. */
export const COORDINATION_NEEDS_CONNECTION =
  "run limits and path locks are enforced only on a control-plane-managed connection";

/**
 * The live session a run limit per key names: its run (null when it can't
 * be shown, a run named by a session id), how long since its last sign of
 * life and how long until its lease runs out, in seconds.
 */
export type RunLimitHolder = {
  run: string | null;
  idle_seconds: number;
  expires_in_seconds: number;
};

/** A full run limit, as the hook is told of it (or works it out itself). */
export type FullRunLimit = {
  id: string;
  max: number;
  active: number;
  across: RunLimitScope;
  mode?: "warn";
  /** Per key: the key's value whose live sessions fill the limit. */
  key?: string;
  holder?: RunLimitHolder;
  /** Per key, with `require_key`: the run has no value for the key. */
  missing_key?: boolean;
  /** Grouped admission is declared but unsupported by this runtime. */
  unsupported_group_by?: string;
  /** A local grouped limit counts synchronous dispatch calls rather than runs. */
  unit?: "dispatches";
  /**
   * A local grouped limit: the oldest dispatch lease that fills it, by its
   * parent session's short ref, and whether that session has been quiet
   * longer than a heartbeat lease. Never on the wire.
   */
  dispatch_holder?: {
    session: string | null;
    idle_seconds: number;
    expires_in_seconds: number;
    quiet: boolean;
  };
  /**
   * Counted by the control plane: its runs are stopped in the console, not
   * with `nodrail stop` on this machine. Never on the wire.
   */
  connected?: boolean;
};

const ago = (seconds: number) =>
  seconds < 60
    ? "less than a minute ago"
    : `${Math.round(seconds / 60)} min ago`;

const within = (seconds: number) =>
  `${Math.max(1, Math.ceil(seconds / 60))} min`;

/** What a run limit per key says: whose session holds the value, and how to free it. */
function keyReason(limit: FullRunLimit, name: string) {
  if (limit.missing_key)
    return `run limit ${limit.id} counts runs per ${name}, and this run has no value for key ${name}. Give it one from a source the key declares (see keys: in nodrail.yaml).`;
  const { holder } = limit;
  const sessions = `${limit.active} of ${limit.max} live ${limit.max === 1 ? "session" : "sessions"}`;
  const who = holder
    ? `: ${holder.run ? `run ${holder.run}` : "another run"} was last active ${ago(holder.idle_seconds)}`
    : "";
  // Connected, a run is stopped in the console; on this machine, by name.
  const stop = limit.connected
    ? "Stop that run in the console"
    : holder?.run
      ? `Stop that run (nodrail stop ${holder.run} --reason <why>)`
      : "Stop that run";
  const free = holder
    ? `${stop} or end its session; else its lease runs out ${within(holder.expires_in_seconds)} from now if it stays quiet.`
    : `${stop} or end its session; else its lease runs out once it stays quiet.`;
  return `run limit ${limit.id}: ${name} ${limit.key ?? "(unknown)"} already has ${sessions}${who}. ${free}`;
}

/** What a full local grouped limit says: whose dispatch holds it, and how it is freed. */
function dispatchReason(limit: FullRunLimit) {
  const count = `run limit ${limit.id}: ${limit.active} of ${limit.max} synchronous agent dispatches are active in ${limit.across}`;
  const holder = limit.dispatch_holder;
  if (!holder) return { said: `${count}.`, free: "" };
  const session = holder.session ? `session ${holder.session}` : "a session";
  const who = holder.quiet
    ? `; the oldest is ${session}'s, whose status is unknown: it was last active ${ago(holder.idle_seconds)}`
    : `; the oldest is ${session}'s, last active ${ago(holder.idle_seconds)}`;
  const release = holder.session
    ? ` If that session has ended, \`nodrail dispatch release ${holder.session} --confirm-ended\` frees it now.`
    : " If that session has ended, `nodrail dispatch list` names it to release.";
  return {
    said: `${count}${who}.`,
    free: `It is given back when that dispatch finishes or its session stops or ends; else ${within(holder.expires_in_seconds)} from now if the session stays quiet.${release}`,
  };
}

/**
 * The reason the hook gives when a run limit is full; with `mode: warn`,
 * the warning it gives as the call goes ahead.
 */
export const runLimitReason = (limit: FullRunLimit) => {
  if (limit.unit === "dispatches" && !limit.unsupported_group_by) {
    const { said, free } = dispatchReason(limit);
    return limit.mode === "warn"
      ? `Nodrail: warning: ${said} This call goes ahead: the limit only warns.`
      : `Nodrail: ${said} ${free ? `${free} ` : ""}Wait for one to finish, then retry.`;
  }
  const name = limitKey(limit);
  const said = limit.unsupported_group_by
    ? `run limit ${limit.id} groups by brief field ${limit.unsupported_group_by}, which this runtime cannot enforce yet`
    : name
      ? keyReason(limit, name)
      : `run limit ${limit.id}: ${limit.active} of ${limit.max} runs are active in ${limit.across}.`;
  if (limit.mode === "warn")
    return `Nodrail: warning: ${said} This call goes ahead: the limit only warns.`;
  if (limit.unsupported_group_by)
    return `Nodrail: ${said}. This call is blocked until the runtime supports brief-field admission.`;
  return name
    ? `Nodrail: ${said} Then retry.`
    : `Nodrail: ${said} Wait for one to finish or end an idle session, then retry.`;
};

/** The reason the hook gives when another active run holds a path lock. */
export const pathLockReason = (lock: { id: string; holder: string | null }) =>
  `Nodrail: path lock ${lock.id} is held by ${lock.holder ? `run ${lock.holder}` : "another active run"}. Work on other files until that run ends, then retry.`;
