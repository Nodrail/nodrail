// The revision the work is at, as the runtime observes it, for gate
// requirements with `subject: revision`: the commit, plus the uncommitted
// changes (tracked diffs, and untracked files that git doesn't ignore, by
// name and content). Two readings are equal only when nothing in the work
// tree changed between them. Anything that can't be read makes the
// revision unknown, never a match. Node only.
//
// Git runs hardened (gitEnvironment, hardenedArgs): no system or global
// config, no fsmonitor, hooks, textconv, external diff or filter driver, and
// no replace refs, so the repository's or the user's config can neither run
// a program nor change the bytes git compares. A repository whose config
// includes other files, or whose index hides changes (assume-unchanged,
// skip-worktree, sparse checkout), has no readable revision.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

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
 * Git's environment, without the caller's `GIT_*` variables (which can
 * point git elsewhere or inject config) and without system or global
 * config, which anyone running as this user can write.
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
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NOTHING,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  return hardened as NodeJS.ProcessEnv;
}

let lineEndings: string[] | null = null;
/**
 * The person's own line-ending settings (`core.autocrlf`, `core.eol`), read
 * once from their system and global config and passed back explicitly: the
 * only part of that config a reading keeps, and only known values.
 */
function lineEndingConfig(): string[] {
  if (lineEndings) return lineEndings;
  const allowed: Record<string, RegExp> = {
    "core.autocrlf": /^(?:true|false|input)$/i,
    "core.eol": /^(?:lf|crlf|native)$/i,
  };
  const read = (scope: string, key: string) => {
    const result = spawnSync("git", ["config", scope, "--get", key], {
      encoding: "utf8",
      timeout: 2000,
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !name.toUpperCase().startsWith("GIT_"),
        ),
      ) as NodeJS.ProcessEnv,
    });
    const value = result.status === 0 ? result.stdout.trim() : "";
    return allowed[key]!.test(value) ? value : null;
  };
  lineEndings = Object.keys(allowed).flatMap((key) => {
    const value = read("--global", key) ?? read("--system", key);
    return value ? ["-c", `${key}=${value.toLowerCase()}`] : [];
  });
  return lineEndings;
}

/**
 * The `-c` options before every git command: nothing the repository's
 * config names runs, and each filter driver it defines is emptied, so
 * content is compared and copied as stored.
 */
export function hardenedArgs(filters: string[] = []): string[] {
  return [
    "-c",
    "core.fsmonitor=false",
    "-c",
    `core.hooksPath=${NOTHING}`,
    "-c",
    "core.untrackedCache=false",
    ...lineEndingConfig(),
    ...filters.flatMap((name) =>
      ["clean", "smudge", "process"]
        .flatMap((key) => ["-c", `filter.${name}.${key}=`])
        .concat(["-c", `filter.${name}.required=false`]),
    ),
  ];
}

/**
 * What the repository's own config means for a reading: the filter drivers
 * to empty, or why its revision can't be read. `listed` is
 * `git config -z --no-includes --list` with gitEnvironment.
 */
export function repositoryConfig(listed: Buffer | string): {
  filters: string[];
  problem: string | null;
} {
  const filters = new Set<string>();
  let problem: string | null = null;
  for (const item of listed.toString().split("\0")) {
    if (!item) continue;
    const newline = item.indexOf("\n");
    const key = (newline < 0 ? item : item.slice(0, newline)).toLowerCase();
    const value = newline < 0 ? "true" : item.slice(newline + 1);
    if (/^include(?:if\..*)?\.path$/.test(key))
      problem ??= "the repository's git config includes other files";
    if (key === "core.sparsecheckout" && /^(?:true|yes|on|1)$/i.test(value))
      problem ??= "the work tree is a sparse checkout";
    const filter = /^filter\.(.+)\.(?:clean|smudge|process|required)$/.exec(
      // Subsection names keep their case.
      item.slice(0, newline < 0 ? undefined : newline),
    );
    if (filter?.[1]) filters.add(filter[1]);
  }
  return { filters: [...filters], problem };
}

/** Index entries that hide a change from git: assume-unchanged or skip-worktree. */
export function hiddenEntries(listed: Buffer | string): boolean {
  return listed
    .toString()
    .split("\0")
    .some((entry) => /^[a-z]/.test(entry) || entry.startsWith("S "));
}

/** One git command a reading needs, and what it gets back. */
type Ask = { cwd: string; args: string[]; input?: string };
type Reading = Generator<Ask, ReadResult, Buffer | null>;

export type ReadResult = {
  digest: string | null;
  /** Why it can't be read, when it is a reason the person can act on. */
  problem: string | null;
  /** The work tree's top folder, HEAD, and the filter drivers emptied. */
  root: string | null;
  head: string | null;
  filters: string[];
};

const unknown = (problem: string | null = null): ReadResult => ({
  digest: null,
  problem,
  root: null,
  head: null,
  filters: [],
});

/** Untracked files by name and content, or null when they can't all be read. */
function* untracked(
  root: string,
  args: string[],
): Generator<Ask, Buffer[] | null, Buffer | null> {
  const others = yield {
    cwd: root,
    args: [...args, "ls-files", "--others", "--exclude-standard", "-z"],
  };
  if (!others) return null;
  const names = others.toString("utf8").split("\0").filter(Boolean);
  // A name with a newline can't go through --stdin-paths: unknown, not guessed.
  if (names.length > MAX_UNTRACKED || names.some((name) => name.includes("\n")))
    return null;
  if (!names.length) return [others];
  const contents = yield {
    cwd: root,
    args: [...args, "hash-object", "--stdin-paths", "--no-filters"],
    input: `${names.join("\n")}\n`,
  };
  return contents ? [others, contents] : null;
}

function* reading(cwd: string): Reading {
  // Read from the top of the work tree: from a folder below it, ls-files
  // would list only that folder's untracked files, relative to it, and
  // hash-object would look for them from the top. Same work, same revision.
  const top = yield {
    cwd,
    args: [...hardenedArgs(), "rev-parse", "--show-toplevel"],
  };
  const root = top?.toString("utf8").replace(/\r?\n$/, "");
  if (!root) return unknown();
  const config = yield {
    cwd: root,
    args: ["config", "-z", "--no-includes", "--list"],
  };
  if (!config) return unknown();
  const { filters, problem } = repositoryConfig(config);
  if (problem) return unknown(problem);
  const args = hardenedArgs(filters);
  const index = yield { cwd: root, args: [...args, "ls-files", "-v", "-z"] };
  if (!index) return unknown();
  if (hiddenEntries(index))
    return unknown(
      "the index marks files assume-unchanged or skip-worktree, so changes to them are hidden",
    );
  const head = yield {
    cwd: root,
    args: [...args, "rev-parse", "--verify", "HEAD"],
  };
  if (!head) return unknown();
  const diff = yield {
    cwd: root,
    args: [...args, "diff", "HEAD", "--binary", ...DIFF_FLAGS],
  };
  if (!diff) return unknown();
  const others = yield* untracked(root, args);
  if (!others) return unknown();
  return {
    digest: digestOf([head, diff, ...others]),
    problem: null,
    root,
    head: head.toString("utf8").trim(),
    filters,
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
    let output: Buffer | null = null;
    if (left > 0) {
      const result = spawnSync("git", args, {
        cwd: at,
        env,
        encoding: "buffer",
        timeout: left,
        maxBuffer: MAX_OUTPUT,
        // A Buffer: Node encodes string input with `encoding`, and "buffer"
        // isn't one, so a string here would make every untracked file unknown.
        ...(input === undefined ? {} : { input: Buffer.from(input, "utf8") }),
      });
      output = result.error || result.status !== 0 ? null : result.stdout;
    }
    if (output === null && left <= 0) return unknown();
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
    if (left <= 0) return unknown();
    next = steps.next(await gitAsync(next.value, { env, timeoutMs: left }));
  }
  return next.value;
}

/**
 * `sha256:` over HEAD, the tracked changes against it and the untracked
 * files, or null when git can't say (no repository, no commit, out of time,
 * too much to read, or a repository whose config or index can hide work).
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
