// Git as `nodrail outcome submit` reads it: plain commands in the job's
// clone, their output parsed for counts. Nothing read here leaves the
// machine but numbers, states and the identifiers already public on the
// pull request (its number, branches and merge commit).
import { spawnSync } from "node:child_process";
import { CliError } from "../io.ts";

/** Blame and log on a large repository print a lot; this is the most read. */
const MAX_OUTPUT = 256 * 1024 * 1024;
const GIT_TIMEOUT_MS = 120_000;

export type Git = {
  /** What git printed; a failure is an error that names the command. */
  run(args: string[]): string;
  /** What git printed, or null when it failed (a missing object, say). */
  tryRun(args: string[]): string | null;
};

/** Git in `cwd`, never asking for credentials or opening an editor. */
export function gitIn(cwd: string, env: NodeJS.ProcessEnv = process.env): Git {
  const call = (args: string[]) =>
    spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: MAX_OUTPUT,
      timeout: GIT_TIMEOUT_MS,
      env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" },
    });
  return {
    run(args) {
      const result = call(args);
      if (result.status !== 0)
        throw new CliError(
          `git ${args[0]} failed${result.stderr ? `: ${result.stderr.trim().split("\n")[0]}` : ""}.`,
        );
      return result.stdout;
    },
    tryRun(args) {
      const result = call(args);
      return result.status === 0 ? result.stdout : null;
    },
  };
}

export type Commit = { sha: string; parents: string[]; committedAt: string };

/**
 * The default branch's own commits since `since`, oldest first: its first
 * parents only, so the commits a merge brought in aren't listed apart.
 */
export function firstParentCommits(
  git: Git,
  branch: string,
  since: Date,
): Commit[] {
  const text = git.run([
    "log",
    "--first-parent",
    "--reverse",
    `--since=${since.toISOString()}`,
    "--format=%H %P%x09%cI",
    branch,
    "--",
  ]);
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ids = "", committedAt = ""] = line.split("\t");
      const [sha = "", ...parents] = ids.split(" ").filter(Boolean);
      return { sha, parents, committedAt };
    });
}

/** Whether a commit is in this clone. */
export const hasCommit = (git: Git, sha: string) =>
  git.tryRun(["cat-file", "-e", `${sha}^{commit}`]) !== null;

/** The commit's tree. */
export const treeOf = (git: Git, sha: string) =>
  git.run(["rev-parse", `${sha}^{tree}`]).trim();

/**
 * The tree git makes of `head` merged onto `base`, or null when they
 * conflict. Needs git 2.38 or later.
 */
export function mergedTree(git: Git, base: string, head: string) {
  const out = git.tryRun(["merge-tree", "--write-tree", base, head]);
  return out === null ? null : (out.split("\n")[0] ?? "").trim();
}

/** Commits reachable from `to` and not from `from`. */
export const commitsBetween = (git: Git, from: string, to: string) =>
  git
    .run(["rev-list", `${from}..${to}`])
    .split("\n")
    .filter(Boolean);

export type FileLines = { path: string; added: number; removed: number };

/**
 * Lines added and removed per file between two commits, a renamed or moved
 * file counted by what changed in it (not as all removed and all added),
 * under its path at `to`. Binary files count none.
 */
export function numstat(git: Git, from: string, to: string): FileLines[] {
  // With -z, a rename is `added\tremoved\t` and then its old and new path
  // as fields of their own; any other file is `added\tremoved\tpath`.
  const fields = git
    .run(["diff", "--numstat", "-M", "-z", from, to, "--"])
    .split("\0");
  const files: FileLines[] = [];
  for (let at = 0; at < fields.length; at += 1) {
    const entry = fields[at]!;
    if (!entry) continue;
    const [added = "-", removed = "-", ...rest] = entry.split("\t");
    let path = rest.join("\t");
    if (!path) {
      at += 2;
      path = fields[at] ?? "";
    }
    files.push({
      path,
      added: added === "-" ? 0 : Number(added),
      removed: removed === "-" ? 0 : Number(removed),
    });
  }
  return files;
}

/**
 * Where each file at `from` is at `to`, for those renamed or moved since
 * (the new path) or deleted (null); a file not listed is where it was.
 */
export function pathsSince(git: Git, from: string, to: string) {
  const fields = git
    .run(["diff", "--name-status", "-M", "-z", from, to, "--"])
    .split("\0");
  const moved = new Map<string, string | null>();
  for (let at = 0; at < fields.length; at += 1) {
    const status = fields[at]!;
    if (!status) continue;
    if (status.startsWith("R")) {
      moved.set(fields[at + 1]!, fields[at + 2]!);
      at += 2;
    } else if (status.startsWith("C")) at += 2;
    else {
      if (status === "D") moved.set(fields[at + 1]!, null);
      at += 1;
    }
  }
  return moved;
}

/**
 * How many of the file's lines at `at` git blame attributes to one of
 * `commits`, following the file back through renames; 0 when the file
 * isn't there any more.
 */
export function linesFrom(
  git: Git,
  at: string,
  path: string,
  commits: Set<string>,
) {
  const out = git.tryRun(["blame", "--porcelain", at, "--", path]);
  if (out === null) return 0;
  let count = 0;
  for (const line of out.split("\n")) {
    const header = /^([0-9a-f]{40}) \d+ \d+/.exec(line);
    if (header && commits.has(header[1]!)) count += 1;
  }
  return count;
}

/** The default branch as it stood at `when`: its last own commit by then. */
export function branchAt(git: Git, branch: string, when: Date) {
  return (
    git
      .run([
        "rev-list",
        "-1",
        "--first-parent",
        `--before=${when.toISOString()}`,
        branch,
        "--",
      ])
      .trim() || null
  );
}

export type LaterCommit = { sha: string; committedAt: string; message: string };

/** Commits reachable from `branch` and not from `since`, with their messages. */
export function commitsAfter(
  git: Git,
  since: string,
  branch: string,
): LaterCommit[] {
  return git
    .run(["log", "--format=%H%x1f%cI%x1f%B%x1e", `${since}..${branch}`, "--"])
    .split("\x1e")
    .map((entry) => entry.replace(/^\n/, ""))
    .filter(Boolean)
    .map((entry) => {
      const [sha = "", committedAt = "", message = ""] = entry.split("\x1f");
      return { sha, committedAt, message };
    });
}
