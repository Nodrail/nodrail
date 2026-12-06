// What `nodrail mcp --allow-checks` reads before it offers any check: the
// project's nodrail.yaml and nodrail.lock.yaml, each a file inside the git
// work tree (never a link), committed as they are, the manifest the one its
// lock recorded. A check's command changes only through a reviewed commit.
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { gitEnvironment, hardenedArgs } from "@nodrail/sdk/revision";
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
import { insideTree } from "./check-copy.ts";

function git(cwd: string, args: string[]): Buffer | null {
  const result = spawnSync("git", [...hardenedArgs(), ...args], {
    cwd,
    env: gitEnvironment(),
    encoding: "buffer",
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return result.error || result.status !== 0 ? null : result.stdout;
}

/** The work tree's top folder, as a real path, or null outside a repository. */
function workTreeTop(cwd: string): string | null {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top) return null;
  try {
    return realpathSync(top.toString("utf8").replace(/\r?\n$/, ""));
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
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (stat.isSymbolicLink())
    throw new Error(
      `--allow-checks refuses ${name}: it is a link. Commit the file itself.`,
    );
  const real = realpathSync(path);
  if (!stat.isFile() || !insideTree(top, real))
    throw new Error(
      `--allow-checks refuses ${name}: it isn't a file inside the git work tree.`,
    );
  const text = readFileSync(path);
  const committed = git(top, [
    "cat-file",
    "blob",
    `HEAD:${relative(top, real).split(sep).join("/")}`,
  ]);
  if (!committed || !committed.equals(text))
    throw new Error(
      `--allow-checks refuses ${name}: it isn't committed as it is. Checks run only what a reviewed commit declares; commit the change and restart.`,
    );
  return text.toString("utf8");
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
      },
    ]),
  );
  return { available, manifest, lockText };
}
