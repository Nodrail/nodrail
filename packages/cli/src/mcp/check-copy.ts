// A copy of the work at the revision a check is about, for the check to run
// in. It is built from git's raw objects and the live tree's raw bytes,
// never by a checkout: every file of HEAD from `git cat-file --batch`, and
// with `subject: work`, each tracked change (hidden ones included: files
// marked assume-unchanged or skip-worktree that differ) and untracked,
// not-ignored file as the live tree holds it. A file Git LFS stores is
// copied as the live tree holds it, which git compares equal to its blob.
// No hook, fsmonitor, textconv or filter driver other than Git LFS's runs
// (see sdk/src/revision.ts), and nothing git ignores is copied.
//
// Every file is checked against the blob it should be (`git hash-object
// --no-filters`) after the copy is made, after setup and after the command,
// and the live revision is read again after copying: if any of it differs,
// nothing is recorded. The copy lives in the user's checks folder, outside
// every work tree and protected by the setup guard.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
} from "node:fs";
import nodePath from "node:path";
import { newCopyFolder, removeQuietly, writeBlobs } from "./check-files.ts";
import {
  cleanRevision,
  readWorkRevisionAsync,
  runGit,
  type GitCommand,
  type ReadResult,
} from "@nodrail/sdk/revision";

/** Reading the revision and building the copy: a check's own budget, not a hook's. */
export const COPY_MS = 120_000;
/** Git's answers while copying can be as large as the repository's file list. */
const MAX_LISTING = 256 * 1024 * 1024;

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

/**
 * `target`'s path from `root`, `/`-separated ("" for the root itself), when
 * it is inside; otherwise null. Both are first resolved to the name the file
 * system gives them (`realpath.native`), so on Windows a short 8.3 name
 * (`RUNNER~1`), either separator or a drive letter's case names the same
 * folder as git's long, `/`-separated form. Not looser: a link still
 * resolves to where it points.
 */
export function pathInTree(
  root: string,
  target: string,
  system: {
    realpath: (path: string) => string;
    path: Pick<typeof nodePath, "relative" | "isAbsolute" | "sep">;
  } = { realpath: realpathSync.native, path: nodePath },
): string | null {
  const top = system.realpath(root);
  const real = system.realpath(target);
  if (!insideTree(top, real, system.path)) return null;
  return system.path.relative(top, real).split(system.path.sep).join("/");
}

/**
 * Whether a link at `at` (a path in the copy, `/`-separated) to `target`
 * stays inside the copy: never absolute, never climbing out.
 */
export function linkStaysInside(
  at: string,
  target: string,
  path: Pick<
    typeof nodePath,
    "relative" | "isAbsolute" | "sep" | "resolve" | "dirname"
  > = nodePath,
) {
  if (path.isAbsolute(target) || /^[A-Za-z]:/.test(target)) return false;
  const root = path.resolve("/copy");
  return insideTree(root, path.resolve(root, path.dirname(at), target), path);
}

type Expected =
  | { kind: "file"; oid: string; exec: boolean }
  | { kind: "link"; target: string };

export type CleanCopy = {
  /** Where the check runs: the copy of the folder the server runs in. */
  cwd: string;
  /** The revision the copy is at. */
  revision: string;
  /** The checks folder the copy is in: git in a check looks no higher. */
  ceiling: string;
  /** Why the copy no longer holds that revision's files, or null. */
  verify(): Promise<string | null>;
  /** Records the process group a check's process leads, for a later sweep. */
  group(pid: number): void;
  remove(): void;
};

const split = (listing: Buffer) =>
  listing.toString("utf8").split("\0").filter(Boolean);

/** HEAD's files by path: blobs and links, refusing what a copy can't hold. */
function treeEntries(listing: Buffer) {
  const entries = new Map<string, { mode: string; oid: string }>();
  for (const line of split(listing)) {
    const tab = line.indexOf("\t");
    const [mode = "", type = "", oid = ""] = line.slice(0, tab).split(" ");
    const path = line.slice(tab + 1);
    if (type === "commit")
      throw new Error(
        `the commit has a submodule (${path}), which a copy can't hold`,
      );
    entries.set(path, { mode, oid });
  }
  return entries;
}

/** Runs a named git command, hardened, or throws what failed. */
type Git = (command: GitCommand, input?: string) => Promise<Buffer>;

function gitIn(root: string, filters: string[], deadline: number): Git {
  return async (command, input) => {
    const output = await runGit(root, command, {
      input,
      filters,
      timeoutMs: deadline - Date.now(),
      maxBytes: MAX_LISTING,
    });
    if (!output) throw new Error(`git ${command} failed or ran out of time`);
    return output;
  };
}

/** Each object's content, read from one `git cat-file --batch` by stdin. */
async function objects(git: Git, oids: string[]) {
  const found = new Map<string, Buffer>();
  if (!oids.length) return found;
  let rest = await git("objects", `${oids.join("\n")}\n`);
  for (const oid of oids) {
    const newline = rest.indexOf(0x0a);
    const [named, type, size] = rest.subarray(0, newline).toString().split(" ");
    if (named !== oid || type !== "blob")
      throw new Error("git cat-file answered out of order");
    const length = Number(size);
    found.set(oid, rest.subarray(newline + 1, newline + 1 + length));
    rest = rest.subarray(newline + 1 + length + 1);
  }
  return found;
}

/**
 * The live tree's version of each path the work changed or added, refusing
 * anything that isn't a file or a link, or that is reached through a link.
 */
function liveEntries(root: string, paths: string[]) {
  const found = new Map<string, { kind: "file"; exec: boolean } | Expected>();
  for (const path of paths) {
    if (path.includes("\n")) throw new Error("a file name has a newline in it");
    const live = nodePath.join(root, path);
    if (realpathSync(nodePath.dirname(live)) !== nodePath.dirname(live))
      throw new Error(`${path} is reached through a link`);
    const stat = lstatSync(live);
    if (stat.isSymbolicLink())
      found.set(path, { kind: "link", target: readlinkSync(live) });
    else if (stat.isFile())
      found.set(path, { kind: "file", exec: (stat.mode & 0o111) !== 0 });
    else throw new Error(`${path} is neither a file nor a link`);
  }
  return found;
}

type Plan = {
  expected: Map<string, Expected>;
  blobs: { oid: string; path: string }[];
  live: string[];
};

/**
 * HEAD's files Git LFS stores (the one filter driver a reading trusts), present in
 * the live tree: copied as it holds them, not as the stored pointer.
 */
async function smudged(
  git: Git,
  root: string,
  paths: string[],
  drivers: string[],
) {
  if (!drivers.length || !paths.length) return [];
  const answer = split(await git("filters", `${paths.join("\0")}\0`));
  const found: string[] = [];
  for (let at = 0; at + 2 < answer.length; at += 3)
    if (
      drivers.includes(answer[at + 2]!) &&
      existsSync(nodePath.join(root, answer[at]!))
    )
      found.push(answer[at]!);
  return found;
}

/**
 * What the work changed over HEAD: the paths to copy from the live tree
 * (tracked changes, untracked files, changed files the index hides) and
 * the paths it removed.
 */
async function workChanges(git: Git, read: ReadResult) {
  const changed: string[] = [];
  const removed = new Set<string>(read.hidden.removed);
  const status = split(await git("changes"));
  for (let at = 0; at + 1 < status.length; at += 2) {
    const [code, path] = [status[at]!, status[at + 1]!];
    if (code === "D") removed.add(path);
    else changed.push(path);
  }
  changed.push(...split(await git("untracked")), ...read.hidden.changed);
  return { changed, removed };
}

/** What the copy holds: HEAD's files, then the work's changes over them. */
async function planCopy(
  git: Git,
  read: ReadResult & { root: string },
  subject: "work" | "commit",
): Promise<Plan> {
  const { root } = read;
  const tree = treeEntries(await git("tree"));
  const expected = new Map<string, Expected>();
  const blobs: Plan["blobs"] = [];
  for (const [path, { mode, oid }] of tree) {
    if (mode === "120000") continue; // read below, with the blobs' text
    expected.set(path, { kind: "file", oid, exec: mode === "100755" });
  }
  const links = [...tree].filter(([, { mode }]) => mode === "120000");
  const { changed, removed } =
    subject === "work"
      ? await workChanges(git, read)
      : { changed: [], removed: new Set<string>() };
  for (const path of removed) expected.delete(path);
  const stored = [...expected].flatMap(([path, entry]) =>
    entry.kind === "file" ? [path] : [],
  );
  changed.push(...(await smudged(git, root, stored, read.drivers)));
  const replaced = new Set(changed);
  const kept = links.filter(
    ([path]) => !replaced.has(path) && !removed.has(path),
  );
  const targets = await objects(
    git,
    kept.map(([, { oid }]) => oid),
  );
  for (const [path, { oid }] of kept)
    expected.set(path, {
      kind: "link",
      target: targets.get(oid)!.toString("utf8"),
    });
  for (const path of changed) expected.delete(path);
  for (const [path, entry] of expected)
    if (entry.kind === "file") blobs.push({ oid: entry.oid, path });
  const live = liveEntries(root, changed);
  const files = [...live].filter(([, entry]) => entry.kind === "file");
  if (files.length) {
    const oids = (
      await git("rawHashes", `${files.map(([path]) => path).join("\n")}\n`)
    )
      .toString("utf8")
      .trim()
      .split("\n");
    files.forEach(([path, entry], index) => {
      const exec = (entry as { exec: boolean }).exec;
      expected.set(path, { kind: "file", oid: oids[index]!, exec });
    });
  }
  for (const [path, entry] of live)
    if (entry.kind === "link") expected.set(path, entry);
  return { expected, blobs, live: files.map(([path]) => path) };
}

/** Why the copy's files aren't the expected ones, or null when they are. */
async function verifyCopy(
  git: Git,
  work: string,
  expected: Map<string, Expected>,
): Promise<string | null> {
  const files: [string, { oid: string; exec: boolean }][] = [];
  for (const [path, entry] of expected) {
    const at = nodePath.join(work, path);
    let stat;
    try {
      stat = lstatSync(at);
    } catch {
      return `${path} is missing from the copy`;
    }
    if (entry.kind === "link") {
      if (!stat.isSymbolicLink() || readlinkSync(at) !== entry.target)
        return `${path} isn't the link it was`;
      continue;
    }
    if (!stat.isFile()) return `${path} isn't a file in the copy`;
    if (
      process.platform !== "win32" &&
      ((stat.mode & 0o100) !== 0) !== entry.exec
    )
      return `${path} changed mode in the copy`;
    files.push([at, entry]);
  }
  if (!files.length) return null;
  const oids = (
    await git("rawHashes", `${files.map(([at]) => at).join("\n")}\n`)
  )
    .toString("utf8")
    .trim()
    .split("\n");
  const index = files.findIndex(([, entry], at) => oids[at] !== entry.oid);
  return index < 0
    ? null
    : `${nodePath.relative(work, files[index]![0])} changed in the copy`;
}

/** Writes the planned files into `work`: blobs, live files, modes, then links. */
async function materialize(input: {
  root: string;
  work: string;
  filters: string[];
  plan: Plan;
  deadline: number;
}) {
  const { root, work, plan, deadline } = input;
  mkdirSync(work);
  await writeBlobs(
    root,
    input.filters,
    plan.blobs.map(({ oid, path }) => ({
      oid,
      to: nodePath.join(work, path),
    })),
    deadline,
  );
  for (const path of plan.live) {
    const to = nodePath.join(work, path);
    mkdirSync(nodePath.dirname(to), { recursive: true });
    copyFileSync(nodePath.join(root, path), to);
  }
  // Modes, then links last, so no file is written through one.
  for (const [path, entry] of plan.expected) {
    const to = nodePath.join(work, path);
    if (entry.kind === "file" && process.platform !== "win32")
      chmodSync(to, entry.exec ? 0o755 : 0o644);
    if (entry.kind !== "link") continue;
    mkdirSync(nodePath.dirname(to), { recursive: true });
    const resolved = nodePath.resolve(nodePath.dirname(to), entry.target);
    let type: "dir" | "file" = "file";
    try {
      if (statSync(resolved).isDirectory()) type = "dir";
    } catch {
      // A dangling link, as committed.
    }
    symlinkSync(entry.target, to, type);
  }
}

/**
 * A copy of the work in `cwd` at its current revision (`subject: work`),
 * or of its commit, when the tree is clean (`subject: commit`). Throws why
 * it can't be made.
 */
export async function cleanCopy(
  cwd: string,
  subject: "work" | "commit",
): Promise<CleanCopy> {
  const deadline = Date.now() + COPY_MS;
  const here = realpathSync.native(cwd);
  const read = await readWorkRevisionAsync(here, { budgetMs: COPY_MS });
  if (!read.digest || !read.root || !read.head)
    throw new Error(read.problem ?? "the work's revision can't be read");
  const revision = read.digest;
  // Git names the top long and `/`-separated; the folder may be given short.
  const root = realpathSync.native(read.root);
  if (pathInTree(root, here) === null)
    throw new Error("the folder is outside its git work tree");
  if (subject === "commit" && revision !== cleanRevision(read.head))
    throw new Error(
      "the work has uncommitted or untracked changes, and this check's subject is the commit; commit or stash them",
    );
  const git = gitIn(root, read.filters, deadline);
  const plan = await planCopy(git, { ...read, root }, subject);
  for (const [path, entry] of plan.expected)
    if (entry.kind === "link" && !linkStaysInside(path, entry.target))
      throw new Error(`${path} is a link to ${entry.target}, outside the copy`);
  const { folder, group } = newCopyFolder();
  const work = nodePath.join(folder, "work");
  const remove = () => removeQuietly(folder);
  try {
    await materialize({ root, work, filters: read.filters, plan, deadline });
    const verify = () => verifyCopy(git, work, plan.expected);
    const problem = await verify();
    if (problem) throw new Error(problem);
    // The live tree still at the revision: what was read is what it holds.
    const again = await readWorkRevisionAsync(here, {
      budgetMs: deadline - Date.now(),
    });
    if (again.digest !== revision)
      throw new Error("the work changed while it was copied");
    return {
      cwd: nodePath.join(work, nodePath.relative(root, here)),
      revision,
      ceiling: nodePath.dirname(folder),
      verify,
      group,
      remove,
    };
  } catch (error) {
    remove();
    throw error;
  }
}
