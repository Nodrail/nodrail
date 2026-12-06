// How a reading of the work's revision runs git: its environment and
// options, and what the person's and the repository's config mean for it.
// Kept apart from the reading so each file stays readable; revision.ts
// exports all of it.
/** A key only Nodrail sets, from the environment. */
const PROBE = "nodrail.probe";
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
 * system and global config still apply. Each filter driver in `emptied`
 * (one that isn't Git LFS's, which no tracked file uses) is turned off
 * here, through git's `GIT_CONFIG_*` variables, so no name from config
 * ever becomes a command-line argument.
 */
export function gitEnvironment(
  env: Record<string, string | undefined> = process.env,
  emptied: readonly string[] = [],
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
  // The probe shows in `git config --list`, so a git too old to read
  // these variables (before 2.31) is noticed, never trusted.
  const set = [
    [PROBE, "1"],
    ...emptied.flatMap((name) =>
      ["clean", "smudge", "process", "required"].map((key) => [
        `filter.${name}.${key}`,
        key === "required" ? "false" : "",
      ]),
    ),
  ];
  set.forEach(([key, value], index) => {
    hardened[`GIT_CONFIG_KEY_${index}`] = key!;
    hardened[`GIT_CONFIG_VALUE_${index}`] = value!;
  });
  hardened.GIT_CONFIG_COUNT = String(set.length);
  return hardened as NodeJS.ProcessEnv;
}

/**
 * The `-c` options before every git command, all constant: nothing any
 * config names runs (fsmonitor, hooks).
 */
export const HARDENED_ARGS: readonly string[] = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  `core.hooksPath=${NOTHING}`,
  "-c",
  "core.untrackedCache=false",
];

/** Config an agent can write with `git config` in the repository. */
const UNTRUSTED = new Set(["local", "worktree"]);

/** Why a reading stops, and what the person can do about it. */
export const PROBLEMS = {
  repository:
    "this folder isn't in a git work tree with a commit git trusts (check safe.directory)",
  config: "git couldn't list its config here; Nodrail needs git 2.31 or later",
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
  let probed = false;
  for (let at = 0; at + 1 < items.length; at += 2) {
    const item = items[at + 1]!;
    const newline = item.indexOf("\n");
    const key = newline < 0 ? item : item.slice(0, newline);
    const value = newline < 0 ? "" : item.slice(newline + 1);
    if (UNTRUSTED.has(items[at]!) && /^include(?:if\..*)?\.path$/i.test(key))
      problem ??= PROBLEMS.include;
    probed ||= items[at] === "command" && key === PROBE;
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
  return { filters, drivers, problem: probed ? problem : PROBLEMS.config };
}
