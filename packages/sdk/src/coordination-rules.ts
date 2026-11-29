// Run limits and path locks (engine level 6, document version 5): how many
// runs may be active at once, and which repository paths only one active
// run may change. Both are enforced only with a control-plane connection,
// which sees every run; the hook matches path globs locally and sends only
// rule ids and path digests. No Node modules: browsers bundle this.
import { z } from "zod";
import { expandBraces, globSegment } from "./secrets.ts";

/** The engine level a file asks for to use run limits or path locks. */
export const COORDINATION_ENGINE_LEVEL = 6;

const key = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);
const name = z.string().trim().min(1).max(120);

/** Where a run limit counts active runs: the enrolled project, or the environment. */
export const runLimitScopes = ["project", "environment"] as const;
export type RunLimitScope = (typeof runLimitScopes)[number];

/** Most runs a limit allows at once. */
export const MAX_ACTIVE_RUNS = 1000;

export const runLimit = z
  .object({
    id: key,
    name,
    max: z.number().int().min(1).max(MAX_ACTIVE_RUNS),
    across: z.enum(runLimitScopes),
  })
  .strict();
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

/** The reason the hook gives when a run limit is full. */
export const runLimitReason = (limit: {
  id: string;
  max: number;
  active: number;
  across: RunLimitScope;
}) =>
  `Nodrail: run limit ${limit.id}: ${limit.active} of ${limit.max} runs are active in ${limit.across}. Wait for one to finish or end an idle session, then retry.`;

/** The reason the hook gives when another active run holds a path lock. */
export const pathLockReason = (lock: { id: string; holder: string | null }) =>
  `Nodrail: path lock ${lock.id} is held by ${lock.holder ? `run ${lock.holder}` : "another active run"}. Work on other files until that run ends, then retry.`;
