// A clean copy of the work at the revision a check is about, for the check
// to run in. The revision (sdk/src/revision.ts) is HEAD, the tracked changes
// against it and the untracked files git doesn't ignore; ignored files such
// as node_modules, caches or .env aren't part of it. So the copy is exactly
// that: a detached `git worktree` at HEAD, the tracked changes applied to its
// index and files, and the untracked, not-ignored files copied in. Nothing
// ignored is there, so nothing planted in an ignored path of the live
// checkout can change what the check runs. The copy's revision is read again
// and must equal the work's before anything runs in it.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { workRevision } from "@nodrail/sdk/revision";

/** Past this, git is stopped and the copy fails. */
const GIT_MS = 120_000;
const MAX_OUTPUT = 64 * 1024 * 1024;

/**
 * Whether `target` is `root` or inside it, for this platform's paths: on
 * Windows, another drive or a UNC path is outside, and case doesn't matter.
 */
export function insideTree(
  root: string,
  target: string,
  path: Pick<typeof nodePath, "relative" | "isAbsolute" | "sep"> = nodePath,
) {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/** The work tree's top folder, as a real path, or null outside a repository. */
export function workTreeTop(cwd: string): string | null {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
    timeout: GIT_MS,
  });
  if (top.error || top.status !== 0) return null;
  const path = top.stdout.replace(/\r?\n$/, "");
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function git(cwd: string, args: string[], input?: Buffer): Buffer {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "buffer",
    timeout: GIT_MS,
    maxBuffer: MAX_OUTPUT,
    ...(input ? { input } : {}),
  });
  if (result.error || result.status !== 0) {
    const why = result.error?.message ?? result.stderr.toString("utf8").trim();
    throw new Error(`git ${args[0]} failed: ${why.slice(0, 500)}`);
  }
  return result.stdout;
}

/** Copies one untracked file, or the link it is, as it is. */
function copyUntracked(from: string, to: string) {
  mkdirSync(nodePath.dirname(to), { recursive: true });
  const stat = lstatSync(from);
  if (stat.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
  else if (stat.isFile()) copyFileSync(from, to);
  // Anything else isn't copied; the revision check below then fails.
}

export type CleanCopy = {
  /** Where the check runs: the copy of the folder the server runs in. */
  cwd: string;
  /** The revision the copy is at, the same as the work's. */
  revision: string;
  /** Whether the copy is still at that revision. */
  unchanged(): boolean;
  remove(): void;
};

/**
 * A clean copy of the work in `cwd` at its current revision. Throws when
 * the revision can't be read or the copy doesn't come out at it.
 */
export function cleanCopy(cwd: string): CleanCopy {
  const top = workTreeTop(cwd);
  if (!top) throw new Error("the folder isn't in a git work tree");
  const here = realpathSync(cwd);
  if (!insideTree(top, here))
    throw new Error("the folder is outside its git work tree");
  const revision = workRevision(here);
  if (!revision) throw new Error("the work's revision can't be read");
  const head = git(top, ["rev-parse", "--verify", "HEAD"])
    .toString("utf8")
    .trim();
  const diff = git(top, [
    "diff",
    "HEAD",
    "--binary",
    "--no-ext-diff",
    "--no-color",
  ]);
  const untracked = git(top, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ])
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  const folder = realpathSync(
    mkdtempSync(nodePath.join(tmpdir(), "nodrail-check-")),
  );
  const hooks = nodePath.join(folder, "no-hooks");
  mkdirSync(hooks);
  const root = nodePath.join(folder, "work");
  let added = false;
  const remove = () => {
    if (added)
      spawnSync("git", ["worktree", "remove", "--force", root], {
        cwd: top,
        stdio: "ignore",
        timeout: GIT_MS,
      });
    rmSync(folder, { recursive: true, force: true });
    if (added)
      spawnSync("git", ["worktree", "prune"], {
        cwd: top,
        stdio: "ignore",
        timeout: GIT_MS,
      });
  };
  try {
    // The repository's own hooks don't run for the copy.
    git(top, [
      "-c",
      `core.hooksPath=${hooks}`,
      "worktree",
      "add",
      "--detach",
      "--quiet",
      root,
      head,
    ]);
    added = true;
    // To the index too: a new file the work staged is a tracked change.
    if (diff.length)
      git(root, ["apply", "--index", "--binary", "--whitespace=nowarn"], diff);
    for (const name of untracked)
      copyUntracked(nodePath.join(top, name), nodePath.join(root, name));
    const copied = nodePath.join(root, nodePath.relative(top, here));
    if (workRevision(copied) !== revision)
      throw new Error("the clean copy doesn't come out at the work's revision");
    return {
      cwd: copied,
      revision,
      unchanged: () => workRevision(copied) === revision,
      remove,
    };
  } catch (error) {
    remove();
    throw error;
  }
}
