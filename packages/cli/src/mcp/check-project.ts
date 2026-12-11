// What `nodrail mcp --allow-checks` reads before it offers any check: the
// project's nodrail.yaml and nodrail.lock.yaml, each a file inside the git
// work tree (never a link), unchanged from HEAD as git compares them (line
// endings converted as the person's config says), the manifest the one its
// lock recorded. A check's command changes only through a reviewed commit.
import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import {
  filterProblem,
  gitEnvironment,
  HARDENED_ARGS,
  repositoryConfig,
} from "@nodrail/sdk/revision";
import type { PolicyDocument } from "@nodrail/sdk";
import { declaredChecks } from "@nodrail/sdk/yaml";
import { parse } from "yaml";
import { contractOf } from "../commands/evidence-shared.ts";
import { policyHere } from "../commands/policy-here.ts";
import { definitionOf, type CheckConfig } from "../project/check-result.ts";
import {
  LOCK_FILE,
  MANIFEST_FILE,
  readLock,
  sha256,
} from "../project/lockfile.ts";
import { pathInTree } from "./check-copy.ts";

/**
 * Runs git hardened, with `filters` turned off: its output, or null. The
 * arguments are constant; a path goes on stdin or in `--path=`.
 */
function git(
  cwd: string,
  args: readonly string[],
  given: { filters?: string[]; input?: Buffer | string } = {},
) {
  const result = spawnSync("git", [...HARDENED_ARGS, ...args], {
    cwd,
    env: gitEnvironment(process.env, given.filters),
    encoding: "buffer",
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
    // A Buffer: "buffer" isn't an encoding Node can encode a string with.
    ...(given.input === undefined ? {} : { input: Buffer.from(given.input) }),
  });
  return result.error || result.status !== 0 ? null : result.stdout;
}

/**
 * A file's bytes, read through one descriptor opened without following a
 * link, so what is checked is what is read; null when it isn't there.
 */
function readOnce(path: string, name: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") throw linkRefused(name);
    throw error;
  }
  try {
    // 64-bit file ids (NTFS puts a sequence number in the top bits) don't
    // fit a double: compare them whole.
    const opened = fstatSync(fd, { bigint: true });
    // Windows opens through a link: the name must still be this file.
    const named = lstatSync(path, { bigint: true });
    if (named.isSymbolicLink()) throw linkRefused(name);
    if (
      !opened.isFile() ||
      opened.dev !== named.dev ||
      opened.ino !== named.ino
    )
      throw new Error(
        `--allow-checks refuses ${name}: it isn't a file inside the git work tree.`,
      );
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

const linkRefused = (name: string) =>
  new Error(
    `--allow-checks refuses ${name}: it is a link. Commit the file itself.`,
  );

/** The work tree's top folder, as a real path, or null outside a repository. */
function workTreeTop(cwd: string): string | null {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top) return null;
  try {
    // The name the file system gives it: git's is long and `/`-separated.
    return realpathSync.native(top.toString("utf8").replace(/\r?\n$/, ""));
  } catch {
    return null;
  }
}

/**
 * One project file as it is on disk, or null when it isn't there. Refused
 * when it is a link, resolves outside the work tree, or isn't committed as
 * it is.
 */
function projectFile(root: string, top: string, name: string): string | null {
  const path = join(root, name);
  const text = readOnce(path, name);
  if (text === null) return null;
  const inTree = pathInTree(top, path);
  if (inTree === null)
    throw new Error(
      `--allow-checks refuses ${name}: it isn't a file inside the git work tree.`,
    );
  const differs = changedFromHead(top, inTree, text);
  if (differs !== null && differs !== "changed")
    throw new Error(`--allow-checks refuses ${name}: ${differs}.`);
  if (differs)
    throw new Error(
      `--allow-checks refuses ${name}: it isn't committed as it is. Checks run only what a reviewed commit declares; commit the change and restart.`,
    );
  return text.toString("utf8");
}

/**
 * Null when `text`, the file at `path` (from the top, `/`-separated), is
 * the blob HEAD has there, as `git diff` compares them: cleaned as the
 * person's config says, so a CRLF checkout of an LF commit is unchanged.
 * The bytes read are hashed, not the index's entry, which assume-unchanged
 * can blind; filter drivers other than Git LFS's are off, so one can only
 * make the file differ. Otherwise "changed", or why it can't be compared.
 */
function changedFromHead(
  top: string,
  path: string,
  text: Buffer,
): string | null {
  if (path.startsWith("-") || path.includes("\n"))
    return "its path can't be passed to git";
  const listed = git(top, ["config", "--list", "-z", "--show-scope"]);
  if (!listed) return "git couldn't list its config here";
  const { filters, problem } = repositoryConfig(listed);
  if (problem) return problem;
  const covering = git(top, ["check-attr", "--stdin", "-z", "filter"], {
    filters,
    input: `${path}\0`,
  })
    ?.toString("utf8")
    .split("\0")[2];
  if (covering && filters.includes(covering)) return filterProblem(covering);
  const committed = git(top, ["cat-file", "--batch-check=%(objectname)"], {
    input: `HEAD:${path}\n`,
  });
  const current = git(top, ["hash-object", "--stdin", `--path=${path}`], {
    filters,
    input: text,
  });
  const same =
    committed !== null &&
    current !== null &&
    committed.toString("utf8").trim() === current.toString("utf8").trim();
  return same ? null : "changed";
}

/** The manifest and lock as they are now, checked to be the project's own. */
export function readLocked(root: string) {
  const top = workTreeTop(root);
  if (!top)
    throw new Error(
      "--allow-checks needs a git work tree: a check's result is bound to its revision.",
    );
  const manifest = projectFile(root, top, MANIFEST_FILE);
  const lockText = projectFile(root, top, LOCK_FILE);
  return { manifest, lockText };
}

export type Selected = {
  check: CheckConfig;
  contract: ReturnType<typeof contractOf>;
  /** The digest of the check's definition, recorded with each run. */
  definition: string;
  /** The locked policy: a check about a key reads its declaration here. */
  policy: PolicyDocument;
};

/**
 * The declared checks, each with its pinned contract, from a locked,
 * committed project whose nodrail.yaml is the one its lock recorded.
 */
export function prepareChecks(root: string, home: string) {
  const { manifest, lockText } = readLocked(root);
  const lock = lockText === null ? null : readLock(lockText);
  if (manifest === null || lock === null)
    throw new Error(
      "--allow-checks needs a locked Nodrail project in the server's working directory.",
    );
  if (typeof lock === "string") throw new Error(lock);
  if (sha256(manifest) !== lock.manifest.sha256)
    throw new Error(
      `--allow-checks refuses to start: ${MANIFEST_FILE} changed since it was locked. Review the change and run \`nodrail policy lock\`.`,
    );
  const checks = declaredChecks.parse(parse(manifest)?.checks ?? {});
  const policy = policyHere({ cwd: root, home, proposed: { manifest, lock } });
  const available = new Map<string, Selected>(
    Object.entries(checks).map(([name, check]) => [
      name,
      {
        check,
        // Validated against the team's contract when it runs: one that
        // refuses a result records it as invalid evidence.
        contract: contractOf(policy, name, "runtime-observed"),
        definition: definitionOf(name, check),
        policy,
      },
    ]),
  );
  return { available, manifest, lockText };
}
