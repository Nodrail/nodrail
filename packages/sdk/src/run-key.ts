// Which run a hook event belongs to, and where the local run files are kept.
// No zod and no YAML: the Cloud hook bundles this and must stay small.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { nonEmptyText } from "./text.ts";

export type Environment = Record<string, string | undefined>;

/** Run keys are at most this long, as runs take them. */
const MAX_KEY = 200;

/** How long one git command may take before the hook stops waiting. */
const GIT_TIMEOUT_MS = 5000;

/**
 * Whatever git prints, or "" when it fails or isn't there. A git that
 * doesn't answer in time throws: guessing "not a repository" then would
 * keep the run somewhere else (~/.nodrail) and lose its history.
 */
export function git(cwd: string, args: string[]) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")
    throw new Error(
      `git didn't answer within ${GIT_TIMEOUT_MS / 1000} s, so the run's history can't be found.`,
    );
  return result.status === 0 ? result.stdout.trim() : "";
}

/**
 * Where Nodrail keeps local files for this folder: `nodrail` in the shared git
 * directory, so worktrees share it and it is never committed, or ~/.nodrail
 * outside git, the home folder read from `env` (HOME) like everything else
 * the hook is given.
 */
export function nodrailDirectory(cwd: string, env: Environment = process.env) {
  const common = git(cwd, ["rev-parse", "--git-common-dir"]);
  if (!common) return join(env.HOME || homedir(), ".nodrail");
  return join(isAbsolute(common) ? common : resolve(cwd, common), "nodrail");
}

/**
 * Where this machine keeps the leases of limits `across: machine` for the
 * repository `cwd` is in: one folder per repository under ~/.nodrail/leases,
 * named by a digest of its first root commit, so every clone and worktree of
 * it on this machine share it and no remote setting moves it; before its
 * first commit, of its origin's host/owner/name, else of its shared git
 * folder. Null outside git. The setup guard keeps agents' commands out of
 * the whole folder.
 */
export function machineLeaseDirectory(
  cwd: string,
  env: Environment = process.env,
) {
  const common = git(cwd, ["rev-parse", "--git-common-dir"]);
  if (!common) return null;
  const [root] = git(cwd, ["rev-list", "--max-parents=0", "HEAD"])
    .split("\n")
    .filter(Boolean)
    .sort();
  const remote = repositoryName(git(cwd, ["remote", "get-url", "origin"]));
  const which = root
    ? `root:${root}`
    : remote
      ? `remote:${caseless(remote)}`
      : `local:${isAbsolute(common) ? common : resolve(cwd, common)}`;
  const name = createHash("sha256").update(which).digest("hex").slice(0, 32);
  return join(machineLeasesRoot(env), name);
}

/** Hosts whose owner and repository names ignore case. */
const CASELESS_HOSTS = new Set(["github.com", "gitlab.com", "bitbucket.org"]);

const caseless = (name: string) =>
  CASELESS_HOSTS.has(name.split("/")[0] ?? "") ? name.toLowerCase() : name;

/** The folder every repository's machine leases are kept under. */
export const machineLeasesRoot = (env: Environment = process.env) =>
  join(env.HOME || homedir(), ".nodrail", "leases");

/**
 * Where the check runner makes its clean copies: `checks` in the person's
 * ~/.nodrail, so the MCP server and the setup guard (which protects it
 * like the ledger) find the same folder whatever temp folder each process
 * is given. It is outside every work tree, and the runner refuses it when a
 * folder above holds a node_modules a resolver climbing from a copy would
 * load from.
 */
export function checksDirectory(env: Environment = process.env) {
  return join(env.HOME || homedir(), ".nodrail", "checks");
}

export type Placement = {
  directory: string;
  run: string | null;
  cwd: string;
  env: Environment;
};

/**
 * Resolve the run and its on-disk location from a host event. `placed` is
 * the same event's placement, found earlier without pinning: git isn't
 * asked again, and only the pin is left to write.
 */
export function runPlacement(
  event: Record<string, unknown>,
  env: Environment,
  { pin = true, placed }: { pin?: boolean; placed?: Placement } = {},
): Placement {
  if (placed && !pin) return placed;
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  const directory = placed?.directory ?? ledgerDirectory(cwd, env);
  const run = runKey(cwd, nonEmptyText(event.session_id), env, {
    pin,
    directory,
    known: placed?.run,
  });
  return { directory, run, cwd, env };
}

/** The run ledger: NODRAIL_LEDGER, else `runs` in the Nodrail directory. */
export function ledgerDirectory(cwd: string, env: Environment = process.env) {
  if (env.NODRAIL_LEDGER) return resolve(cwd, env.NODRAIL_LEDGER);
  return join(nodrailDirectory(cwd, env), "runs");
}

/** Session pins: inside a moved ledger, else next to the ledger. */
function sessionsDirectory(ledger: string, env: Environment) {
  return join(env.NODRAIL_LEDGER ? ledger : dirname(ledger), "sessions");
}

/**
 * A remote as host/owner/name: no scheme, port, credentials or `.git`, so a
 * token in the remote's URL never reaches a run key. Null for a local remote.
 */
export function repositoryName(remote: string): string | null {
  let text = remote.trim();
  if (/^[a-z]:[\\/]/i.test(text)) return null; // a Windows path
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    // scp-like: [user@]host:owner/name
    const scp = /^(?:[^@/]+@)?([^/:]+):(?!\/)(.+)$/.exec(text);
    if (!scp) return null;
    text = `ssh://${scp[1]}/${scp[2]}`;
  }
  if (!URL.canParse(text)) return null;
  const { hostname, pathname } = new URL(text);
  const path = pathname
    .split("/")
    .filter(Boolean)
    .join("/")
    .replace(/\.git$/, "");
  if (!hostname || !path) return null;
  return `${hostname.toLowerCase()}/${path}`;
}

/** The branch every session starts from: origin's HEAD, else main or master. */
function isDefaultBranch(cwd: string, branch: string) {
  const head = git(cwd, [
    "symbolic-ref",
    "--quiet",
    "refs/remotes/origin/HEAD",
  ]);
  if (head) return head === `refs/remotes/origin/${branch}`;
  return branch === "main" || branch === "master";
}

/**
 * `<repo>/<branch>`, or `session:<id>` on the default branch, on a detached
 * HEAD or outside git, where a branch doesn't name one piece of work.
 */
function computeKey(cwd: string, sessionId: string | null) {
  const session = sessionId ? `session:${sessionId}` : null;
  const branch = git(cwd, ["branch", "--show-current"]);
  if (!branch || isDefaultBranch(cwd, branch)) return session;
  const remote = repositoryName(git(cwd, ["remote", "get-url", "origin"]));
  const repo = remote ?? basename(git(cwd, ["rev-parse", "--show-toplevel"]));
  return repo ? `${repo}/${branch}` : branch;
}

/**
 * The key pinned to a session. The first event of a session stores it, and
 * every later one reuses it, so switching branch can't move work to a run
 * with no history. The first writer wins: a file created only if missing.
 */
function pinned(file: string, key: () => string | null, write: boolean) {
  try {
    const kept = readFileSync(file, "utf8").trim();
    if (kept) return kept.slice(0, MAX_KEY);
  } catch {
    // Not pinned yet.
  }
  const computed = key()?.slice(0, MAX_KEY) ?? null;
  if (!computed || !write) return computed;
  try {
    writeFileSync(file, computed, { flag: "wx" });
    return computed;
  } catch {
    // Another event of this session pinned it first, or the folder is read-only.
    try {
      return readFileSync(file, "utf8").trim().slice(0, MAX_KEY) || computed;
    } catch {
      return computed;
    }
  }
}

/**
 * The run a call belongs to. NODRAIL_RUN when set; otherwise the key pinned
 * to the session: `<repo>/<branch>` where the session started, or
 * `session:<id>` on the default branch. Null with neither a run nor a session.
 * `directory` (the ledger's) and `known` (the key, as found for the same
 * event) spare asking git again.
 */
export function runKey(
  cwd: string,
  sessionId: string | null,
  env: Environment = process.env,
  {
    pin = true,
    directory,
    known,
  }: { pin?: boolean; directory?: string; known?: string | null } = {},
): string | null {
  const named = env.NODRAIL_RUN?.trim();
  if (named) return named.slice(0, MAX_KEY);
  const compute = () => known ?? computeKey(cwd, sessionId);
  if (!sessionId) return compute()?.slice(0, MAX_KEY) ?? null;
  const sessions = sessionsDirectory(
    directory ?? ledgerDirectory(cwd, env),
    env,
  );
  try {
    if (pin) mkdirSync(sessions, { recursive: true });
  } catch {
    // Unpinned, the key is still the right one for this event.
  }
  const name = createHash("sha256").update(sessionId).digest("hex");
  return pinned(join(sessions, name.slice(0, 32)), compute, pin);
}

/** The branch each folder is on, read once per hook process. */
const branches = new Map<string, string>();
export function currentBranch(cwd: string) {
  let branch = branches.get(cwd);
  if (branch === undefined) {
    branch = git(cwd, ["branch", "--show-current"]);
    branches.set(cwd, branch);
  }
  return branch;
}
