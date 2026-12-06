// The revision the work is at, as the runtime observes it, for gate
// requirements with `subject: revision`: the commit, plus the uncommitted
// changes (tracked diffs, and untracked files that git doesn't ignore, by
// name and content). Two readings are equal only when nothing in the work
// tree changed between them. Anything that can't be read makes the
// revision unknown, never a match, with the reason and what to do. Node only.
//
// What git reads is the person's: their system and global config apply as
// they do for them (safe.directory, core.excludesFile, line endings). What
// an agent can change with an ordinary git command in the repository can't
// steer a reading: no fsmonitor, hook, textconv or external diff runs from
// any config, the caller's GIT_* variables are dropped, and the
// repository's own config may not include other files. The only filter
// driver that runs, from any config, is Git LFS's as `git lfs install`
// writes it; tracked files using any other make the revision unknown. The
// setup guard keeps agents from writing the person's git config.
// Files the index hides (assume-unchanged, skip-worktree, sparse checkout)
// are read from the work tree as their own part of the revision.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/** All of git's work for one reading, so a hook stays inside its host's time limit. */
const TOTAL_MS = 5000;
/** Past this much diff, the revision is unknown rather than read slowly. */
const MAX_OUTPUT = 32 * 1024 * 1024;
/** Past this many untracked files, the revision is unknown. */
const MAX_UNTRACKED = 2000;
/** Git reads this path as an empty file, on Windows too. */
const NOTHING = "/dev/null";

/** The diff options every reading uses: raw bytes, nothing run. */
export const DIFF_FLAGS = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--ignore-submodules=none",
] as const;

/**
 * Git's environment, without the caller's `GIT_*` variables, which can
 * point git at another repository or inject config. The person's own
 * system and global config still apply.
 */
export function gitEnvironment(
  env: Record<string, string | undefined> = process.env,
): NodeJS.ProcessEnv {
  const kept = Object.entries(env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && !entry[0].toUpperCase().startsWith("GIT_"),
  );
  const hardened: Record<string, string> = {
    ...Object.fromEntries(kept),
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  };
  return hardened as NodeJS.ProcessEnv;
}

/**
 * The `-c` options before every git command: nothing any config names runs
 * (fsmonitor, hooks), and each filter driver in `emptied` (the
 * repository's own, which no tracked file uses) is turned off.
 */
export function hardenedArgs(emptied: string[] = []): string[] {
  return [
    "-c",
    "core.fsmonitor=false",
    "-c",
    `core.hooksPath=${NOTHING}`,
    "-c",
    "core.untrackedCache=false",
    ...emptied.flatMap((name) =>
      ["clean", "smudge", "process"]
        .flatMap((key) => ["-c", `filter.${name}.${key}=`])
        .concat(["-c", `filter.${name}.required=false`]),
    ),
  ];
}

/** Config an agent can write with `git config` in the repository. */
const UNTRUSTED = new Set(["local", "worktree"]);

/** Why a reading stops, and what the person can do about it. */
export const PROBLEMS = {
  repository:
    "this folder isn't in a git work tree with a commit git trusts (check safe.directory)",
  config: "git couldn't list its config here; Nodrail needs git 2.26 or later",
  include:
    "the repository's own git config includes other files; move the include to your global git config",
  index: "git couldn't read the index",
  diff: "git couldn't diff the work tree against HEAD, or the changes are over 32 MB; commit some of them",
  untracked:
    "there are more than 2000 untracked files, or one with a newline in its name; ignore, commit or rename them",
  hashing: "git couldn't read the untracked or hidden files",
  time: "git took more than its time to read the work tree",
} as const;

/**
 * The only filter driver a reading lets run: Git LFS's, exactly as `git lfs
 * install` writes it, or `git lfs install --skip-smudge` (git-lfs's
 * lfs/attribute.go). Any other, from any config, could clean a changed
 * file into the commit's blob, so the agent's edit would read as clean.
 */
export const GIT_LFS_FILTERS: Record<string, string>[] = [
  {
    clean: "git-lfs clean -- %f",
    smudge: "git-lfs smudge -- %f",
    process: "git-lfs filter-process",
    required: "true",
  },
  {
    clean: "git-lfs clean -- %f",
    smudge: "git-lfs smudge --skip -- %f",
    process: "git-lfs filter-process --skip",
    required: "true",
  },
];

/** Why a filter driver a tracked file uses stops a reading. */
export const filterProblem = (name: string) =>
  `tracked files use the git filter driver "${name}", and Nodrail trusts only the standard Git LFS filter as \`git lfs install\` writes it; remove the driver or restore Git LFS's`;

type Config = {
  /** Filter drivers that aren't Git LFS's, which a reading turns off. */
  filters: string[];
  /** Git LFS's, which applies. */
  drivers: string[];
  problem: string | null;
};

/**
 * What the config means for a reading. `listed` is
 * `git config --list -z --show-scope`: scope, then key and value.
 */
export function repositoryConfig(listed: Buffer | string): Config {
  const items = listed.toString().split("\0");
  // Each driver's keys as git resolves them: the last level wins.
  const defined = new Map<string, Map<string, string>>();
  let problem: string | null = null;
  for (let at = 0; at + 1 < items.length; at += 2) {
    const item = items[at + 1]!;
    const newline = item.indexOf("\n");
    const key = newline < 0 ? item : item.slice(0, newline);
    const value = newline < 0 ? "" : item.slice(newline + 1);
    if (UNTRUSTED.has(items[at]!) && /^include(?:if\..*)?\.path$/i.test(key))
      problem ??= PROBLEMS.include;
    // Subsection names keep their case: filter.<name>.<key>.
    const filter = /^filter\.(.+)\.([^.]+)$/i.exec(key);
    if (!filter) continue;
    const keys = defined.get(filter[1]!) ?? new Map<string, string>();
    defined.set(filter[1]!, keys.set(filter[2]!.toLowerCase(), value));
  }
  const filters: string[] = [];
  const drivers: string[] = [];
  for (const [name, keys] of defined)
    (keys.size === 4 &&
    GIT_LFS_FILTERS.some((lfs) =>
      Object.entries(lfs).every(([key, value]) => keys.get(key) === value),
    )
      ? drivers
      : filters
    ).push(name);
  return { filters, drivers, problem };
}

/** Index entries flagged assume-unchanged or skip-worktree, from `ls-files -v`. */
export function hiddenEntries(listed: Buffer | string): boolean {
  return /(?:^|\0)(?:[a-z]|S) /.test(listed.toString());
}

/** One git command a reading needs, and what it gets back. */
type Ask = { cwd: string; args: string[]; input?: string };
type Step<T> = Generator<Ask, T, Buffer | null>;

/** The paths the index hides, as the copy of the work must take them. */
export type Hidden = { changed: string[]; removed: string[] };

export type ReadResult = {
  digest: string | null;
  /** Why it can't be read, and what to do about it. */
  problem: string | null;
  /**
   * The work tree's top folder, HEAD, the repository's filter drivers
   * turned off, and the person's that apply.
   */
  root: string | null;
  head: string | null;
  filters: string[];
  drivers: string[];
  hidden: Hidden;
};

const unknown = (problem: string | null): ReadResult => ({
  digest: null,
  problem,
  root: null,
  head: null,
  filters: [],
  drivers: [],
  hidden: { changed: [], removed: [] },
});

const lines = (output: Buffer) =>
  output.toString("utf8").trim().split("\n").filter(Boolean);
const entries = (output: Buffer) =>
  output.toString("utf8").split("\0").filter(Boolean);

/**
 * The repository's filter driver a tracked file uses, if any: then git
 * would run the repository's own program, so the revision is unknown.
 */
function* usedFilter(
  root: string,
  filters: string[],
): Step<string | null | undefined> {
  if (!filters.length) return null;
  const args = hardenedArgs(filters);
  const tracked = yield { cwd: root, args: [...args, "ls-files", "-z"] };
  if (!tracked) return undefined;
  if (!tracked.length) return null;
  const attributes = yield {
    cwd: root,
    args: [...args, "check-attr", "--stdin", "-z", "filter"],
    input: tracked.toString("utf8"),
  };
  if (!attributes) return undefined;
  const answer = entries(attributes);
  for (let at = 2; at < answer.length; at += 3)
    if (filters.includes(answer[at]!)) return answer[at]!;
  return null;
}

/**
 * What the index hides, read from the work tree: each flagged file whose
 * content (cleaned as git would) differs from its index entry, a flagged
 * file gone from the tree (assume-unchanged only: sparse checkouts leave
 * skip-worktree files out), and flagged links and folders as they are.
 * Null when it can't be read; `part` empty when nothing differs.
 */
function* hiddenPart(
  root: string,
  args: string[],
): Step<{ part: string; hidden: Hidden } | null> {
  const hidden: Hidden = { changed: [], removed: [] };
  const flags = yield { cwd: root, args: [...args, "ls-files", "-v", "-z"] };
  if (!flags) return null;
  if (!hiddenEntries(flags)) return { part: "", hidden };
  const staged = yield {
    cwd: root,
    args: [...args, "ls-files", "-s", "-v", "-z"],
  };
  if (!staged) return null;
  const { marks, files } = flagged(root, staged, hidden);
  if (files.some(({ path }) => path.includes("\n"))) return null;
  if (files.length) {
    const hashed = yield {
      cwd: root,
      args: [...args, "hash-object", "--stdin-paths"],
      input: `${files.map(({ path }) => path).join("\n")}\n`,
    };
    if (!hashed) return null;
    const oids = lines(hashed);
    files.forEach(({ path, oid }, index) => {
      if (oids[index] === oid) return;
      hidden.changed.push(path);
      marks.push(`${path}\0${oids[index]}`);
    });
  }
  return { part: marks.length ? `hidden\0${marks.join("\0")}` : "", hidden };
}

/**
 * The flagged entries of `ls-files -s -v -z`, as the work tree holds them:
 * marks for what is gone, a link or not a file, and the files to hash.
 */
function flagged(root: string, staged: Buffer, hidden: Hidden) {
  const marks: string[] = [];
  const files: { path: string; oid: string }[] = [];
  for (const entry of entries(staged)) {
    const [tag = "", mode = "", oid = ""] = entry.split(" ", 3);
    const path = entry.slice(entry.indexOf("\t") + 1);
    if (!/^(?:[a-z]|S)$/.test(tag)) continue;
    let stat;
    try {
      stat = lstatSync(join(root, path));
    } catch {
      if (tag !== "s" && tag !== "S") {
        hidden.removed.push(path);
        marks.push(`${path}\0removed`);
      }
      continue;
    }
    if (stat.isFile() && mode !== "120000") files.push({ path, oid });
    else {
      hidden.changed.push(path);
      marks.push(
        `${path}\0${stat.isSymbolicLink() ? `link ${readlinkSync(join(root, path))}` : "other"}`,
      );
    }
  }
  return { marks, files };
}

/** Untracked files by name and content, or null when they can't all be read. */
function* untracked(root: string, args: string[]): Step<Buffer[] | string> {
  const others = yield {
    cwd: root,
    args: [...args, "ls-files", "--others", "--exclude-standard", "-z"],
  };
  if (!others) return PROBLEMS.index;
  const names = entries(others);
  // A name with a newline can't go through --stdin-paths: unknown, not guessed.
  if (names.length > MAX_UNTRACKED || names.some((name) => name.includes("\n")))
    return PROBLEMS.untracked;
  if (!names.length) return [others];
  const contents = yield {
    cwd: root,
    args: [...args, "hash-object", "--stdin-paths", "--no-filters"],
    input: `${names.join("\n")}\n`,
  };
  return contents ? [others, contents] : PROBLEMS.hashing;
}

function* reading(cwd: string): Step<ReadResult> {
  // Read from the top of the work tree: from a folder below it, ls-files
  // would list only that folder's untracked files, relative to it, and
  // hash-object would look for them from the top. Same work, same revision.
  const found = yield {
    cwd,
    args: [
      ...hardenedArgs(),
      "rev-parse",
      "--show-toplevel",
      "--verify",
      "-q",
      "HEAD",
    ],
  };
  const text = found?.toString("utf8").replace(/\r?\n$/, "") ?? "";
  const cut = text.lastIndexOf("\n");
  const root = text.slice(0, Math.max(cut, 0));
  const head = text.slice(cut + 1);
  if (cut < 0 || !root) return unknown(PROBLEMS.repository);
  const config = yield {
    cwd: root,
    args: ["config", "--list", "-z", "--show-scope"],
  };
  if (!config) return unknown(PROBLEMS.config);
  const { filters, drivers, problem } = repositoryConfig(config);
  if (problem) return unknown(problem);
  const args = hardenedArgs(filters);
  const used = yield* usedFilter(root, filters);
  if (used === undefined) return unknown(PROBLEMS.index);
  if (used) return unknown(filterProblem(used));
  const hidden = yield* hiddenPart(root, args);
  if (!hidden) return unknown(PROBLEMS.hashing);
  const diff = yield {
    cwd: root,
    args: [...args, "diff", "HEAD", "--binary", ...DIFF_FLAGS],
  };
  if (!diff) return unknown(PROBLEMS.diff);
  const others = yield* untracked(root, args);
  if (typeof others === "string") return unknown(others);
  const parts = [Buffer.from(`${head}\n`), diff, ...others];
  if (hidden.part) parts.push(Buffer.from(hidden.part, "utf8"));
  return {
    digest: digestOf(parts),
    problem: null,
    root,
    head,
    filters,
    drivers,
    hidden: hidden.hidden,
  };
}

/** How long one reading may take in all. */
export type ReadOptions = { budgetMs?: number };

/** The reading, with git run synchronously: for hooks. */
export function readWorkRevision(
  cwd: string,
  options: ReadOptions = {},
): ReadResult {
  const deadline = Date.now() + (options.budgetMs ?? TOTAL_MS);
  const env = gitEnvironment();
  const steps = reading(cwd);
  let next = steps.next();
  while (!next.done) {
    const { cwd: at, args, input } = next.value;
    const left = deadline - Date.now();
    if (left <= 0) return unknown(PROBLEMS.time);
    const result = spawnSync("git", args, {
      cwd: at,
      env,
      encoding: "buffer",
      timeout: left,
      maxBuffer: MAX_OUTPUT,
      windowsHide: true,
      // A Buffer: Node encodes string input with `encoding`, and "buffer"
      // isn't one, so a string here would make every untracked file unknown.
      ...(input === undefined ? {} : { input: Buffer.from(input, "utf8") }),
    });
    const output = result.error || result.status !== 0 ? null : result.stdout;
    if (output === null && Date.now() >= deadline)
      return unknown(PROBLEMS.time);
    next = steps.next(output);
  }
  return next.value;
}

/** One git command off the event loop: its output, or null. */
export function gitAsync(
  ask: Ask,
  options: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    maxBytes?: number;
  },
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    if (options.timeoutMs <= 0) return resolve(null);
    const child = spawn("git", ask.args, {
      cwd: ask.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    const timer = setTimeout(() => {
      failed = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > (options.maxBytes ?? MAX_OUTPUT)) {
        failed = true;
        child.kill("SIGKILL");
      } else chunks.push(chunk);
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(
      ask.input === undefined ? undefined : Buffer.from(ask.input, "utf8"),
    );
    child.once("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(failed || code !== 0 ? null : Buffer.concat(chunks));
    });
  });
}

/** The reading, with git run off the event loop and its own time budget. */
export async function readWorkRevisionAsync(
  cwd: string,
  options: ReadOptions = {},
): Promise<ReadResult> {
  const deadline = Date.now() + (options.budgetMs ?? TOTAL_MS);
  const env = gitEnvironment();
  const steps = reading(cwd);
  let next = steps.next();
  while (!next.done) {
    const left = deadline - Date.now();
    if (left <= 0) return unknown(PROBLEMS.time);
    const output = await gitAsync(next.value, { env, timeoutMs: left });
    if (output === null && Date.now() >= deadline)
      return unknown(PROBLEMS.time);
    next = steps.next(output);
  }
  return next.value;
}

/**
 * `sha256:` over HEAD, the tracked changes against it and the untracked
 * files, or null when git can't say (no repository, no commit, out of time,
 * too much to read, or a repository whose own config could steer git).
 */
export function workRevision(cwd: string): string | null {
  return readWorkRevision(cwd).digest;
}

function digestOf(parts: Buffer[]) {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(`${part.length}\n`).update(part);
  return `sha256:${hash.digest("hex")}`;
}

/** A full commit id as git prints it: 40 hex (SHA-1) or 64 hex (SHA-256). */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The revision `workRevision` reads on a clean checkout of `commit`: no
 * tracked change and no untracked file. Computed from the commit alone, so
 * a server can tie CI evidence for a commit to the exact local subject.
 * Null for anything that isn't a full lowercase commit id.
 */
export function cleanRevision(commit: string): string | null {
  if (!COMMIT.test(commit)) return null;
  const empty = Buffer.alloc(0);
  return digestOf([Buffer.from(`${commit}\n`), empty, empty]);
}
