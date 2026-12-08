// What a job that changes setup files (`changes`) is checked against while
// it runs. `nodrail job run` records a digest of the protected files as the
// attempt starts (`run.started.guarded`); the hook compares it before each
// of the session's calls, and the runner once more when the host exits. A
// listed file counts only as what it is (a plain file with one name, or
// not), never by its content, which the job may change. Anything else on
// the protect list changing, or a listed file becoming a link, a folder or
// a second name for another file, means the guard was got around, by a
// call it couldn't read or two calls run at once: from then on every call
// is refused and the attempt ends failed.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { JobAttempt } from "./job-hook.ts";
import { canonicalPath, isWithin } from "./paths.ts";
import {
  setupLift,
  withLedger,
  type SetupGuard,
  type SetupLift,
} from "./rules-guard.ts";
import type { Environment } from "./run-key.ts";

/** The protect list `nodrail apply` writes, from the project folder. */
export const PROTECT_LIST_FILE = ".nodrail/protected.txt";

/** More entries than any setup holds: past this the digest says so. */
const MAX_ENTRIES = 5000;

type Walk = { lines: string[]; left: number };

function entryLine(root: string, path: string, walk: Walk, skip: string[]) {
  if (skip.some((place) => isWithin(path, place))) return;
  if (walk.left-- <= 0) return;
  const name = relative(root, path).split(sep).join("/");
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    walk.lines.push(`${name}\0missing`);
    return;
  }
  if (stat.isSymbolicLink()) {
    walk.lines.push(`${name}\0link\0${readlinkSync(path)}`);
    return;
  }
  if (stat.isDirectory()) {
    walk.lines.push(`${name}\0folder`);
    for (const child of readdirSync(path).sort())
      entryLine(root, join(path, child), walk, skip);
    return;
  }
  if (!stat.isFile()) {
    walk.lines.push(`${name}\0other`);
    return;
  }
  const content = createHash("sha256").update(readFileSync(path)).digest("hex");
  walk.lines.push(`${name}\0file\0${stat.nlink}\0${content}`);
}

/**
 * The digest of a project's protected files as they are on disk, its
 * listed `changes` by kind only. `skip`: places inside the project that
 * change on their own (git's folder, a ledger kept there). The list is
 * read as written, links not followed, so a protected path turned into a
 * link changes the digest. Throws when the protect list can't be read.
 */
export function guardedDigest(
  root: string,
  changes: readonly string[],
  skip: readonly string[] = [],
) {
  const lines = readFileSync(join(root, PROTECT_LIST_FILE), "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  const listed = changes.map((change) => join(root, ...change.split("/")));
  const walk: Walk = { lines: [], left: MAX_ENTRIES };
  const places = [...new Set(lines.map((line) => resolve(root, line)))]
    .filter((path) => isWithin(path, root))
    .sort();
  for (const path of places) entryLine(root, path, walk, [...skip, ...listed]);
  for (const path of listed) {
    let kind = "not a plain file";
    try {
      const stat = lstatSync(path);
      if (stat.isFile() && stat.nlink === 1) kind = "plain file";
    } catch {
      kind = "missing";
    }
    walk.lines.push(`${relative(root, path)}\0listed\0${kind}`);
  }
  if (walk.left < 0) walk.lines.push("\0more entries than are read");
  const digest = createHash("sha256")
    .update(walk.lines.join("\n"), "utf8")
    .digest("hex");
  return `sha256:${digest}`;
}

/**
 * What a job's session may change now: its listed files (`lift`) while the
 * protected files still match the digest its attempt started with, and
 * otherwise nothing, with why every call is refused (`tampered`). No
 * baseline recorded lifts nothing: the guard holds as for any session.
 */
export function jobGuard(
  job: Pick<JobAttempt, "changes" | "guarded"> | null,
  setup: SetupGuard | null,
): { lift: SetupLift | null; tampered: string | null } {
  if (!job || !setup || job.changes.length === 0 || !job.guarded)
    return { lift: null, tampered: null };
  let now: string;
  try {
    now = guardedDigest(setup.root, job.changes, setup.roots ?? []);
  } catch {
    return { lift: null, tampered: "its protect list can't be read" };
  }
  if (now !== job.guarded)
    return {
      lift: null,
      tampered: `a protected file changed, or one of ${job.changes.join(", ")} is no longer a plain file`,
    };
  return { lift: setupLift(setup.root, job.changes), tampered: null };
}

/**
 * The digest a job's attempt starts with, as `nodrail job run` takes it in
 * the project folder, skipping the places the hook skips (git's folders,
 * the ledger); null when the protect list can't be read, so nothing is
 * lifted.
 */
export function attemptGuard(
  root: string,
  changes: readonly string[],
  env: Environment,
): string | null {
  try {
    const project = canonicalPath(root);
    const { roots } = withLedger({ root: project, paths: [] }, [project], env);
    return guardedDigest(project, changes, roots ?? []);
  } catch {
    return null;
  }
}
