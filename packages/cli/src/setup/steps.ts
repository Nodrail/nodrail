import { readFileSync } from "node:fs";
import { join } from "node:path";
import { folderHost } from "../project/host.ts";
import { sha256 } from "../project/lockfile.ts";
import {
  adoptedLink,
  leadsOut,
  linkWrite,
  readAdopted,
  removedSince,
  wroteThrough,
} from "./adopted.ts";
import type { DesiredFile } from "./claude-code.ts";
import {
  HOST_NAMES,
  hostState,
  otherOwners,
  type Runtime,
  type SetupState,
} from "./state.ts";

/** What apply would do to a file. */
export type StepAction = "create" | "update" | "keep" | "remove" | "conflict";
/**
 * One file and what apply would do to it. `through`: the file an adopted
 * link leads to, from the project's real folder, which apply writes
 * through the link under `links: write-through`.
 */
export type Step = {
  path: string;
  action: StepAction;
  why: string;
  through?: string;
};

/**
 * Each file a plan would write or take out, against what is on disk: what
 * apply does to it, or why it is left alone as a conflict.
 */

/** The file's bytes, null when there is none, "folder" when a folder is. */
export function readBytes(
  root: string,
  path: string,
): Buffer | null | "folder" {
  try {
    return readFileSync(join(root, path));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    if (code === "EISDIR") return "folder";
    throw error;
  }
}

/** The state, the host whose files a step is about, and how links are written. */
export type Owner = {
  state: SetupState | null;
  runtime: Runtime;
  links?: "replace" | "write-through";
};

export function fileStep(root: string, owner: Owner, file: DesiredFile): Step {
  const { path, why } = file;
  const adopted = readAdopted(root);
  const link = adoptedLink(root, path, adopted);
  if (link === null)
    // Never through a link: it could lead to a file outside the project.
    return folderHost(root).real(path) === path
      ? againstDisk(root, owner, file, null)
      : {
          path,
          action: "conflict",
          why: `${why}; the path goes through a link`,
        };
  const how = linkWrite(root, path, adopted, owner.links ?? "replace");
  // A link `nodrail import` took over is replaced itself: destroy puts it
  // back.
  if ("replace" in how)
    return {
      path,
      action: "update",
      why: `${why}; replaces your link to ${link} with this file, which nodrail destroy puts back as a link`,
    };
  if ("conflict" in how)
    return { path, action: "conflict", why: `${why}; ${how.conflict}` };
  // links: write-through: only to the file it led to at import.
  return againstDisk(root, owner, file, how.through);
}

/** How a step says what it does: to the file itself, or through a link. */
function wording(through: string | null) {
  if (through === null)
    return {
      adopted: "replaces your imported file, which nodrail destroy puts back",
      other: "already there, not written by nodrail",
      writes: "",
    };
  const at = `through your link to ${through}`;
  return {
    adopted: `writes ${at}, whose content nodrail destroy puts back`,
    other: `${through} changed since import, so nodrail doesn't write ${at}`,
    writes: `; writes ${at}`,
  };
}

/** Why a file that already holds what nodrail writes is kept. */
function matchingWhy(root: string, path: string, why: string, held: boolean) {
  return held || readAdopted(root).files[path] !== undefined
    ? why
    : `${why}; already there, not written by nodrail: destroy leaves it`;
}

/** A file nodrail writes, against what the disk holds there. */
function againstDisk(
  root: string,
  owner: Owner,
  file: DesiredFile,
  through: string | null,
): Step {
  const { path, why } = file;
  const words = wording(through);
  const step = (action: StepAction, said: string): Step =>
    through === null
      ? { path, action, why: said }
      : { path, action, why: said, through };
  const disk = readBytes(root, path);
  // An imported file gone while nodrail holds none of it is the person's
  // removal, never put back on its own.
  const held =
    hostState(owner.state, owner.runtime)?.files[path] !== undefined ||
    otherOwners(owner.state, owner.runtime, path).length > 0;
  if (disk === null)
    return !held && readAdopted(root).files[path] !== undefined
      ? step("conflict", `${why}; ${removedSince(path)}`)
      : step("create", why);
  if (disk === "folder") return step("conflict", `${why}; a folder is there`);
  const now = sha256(disk);
  // A file that already holds what nodrail would write, but that nodrail
  // didn't write (a copy from another clone, or one destroy left as the
  // person's), stays the person's: apply records only what it writes, so
  // destroy leaves it. Say so, rather than look like nodrail's.
  if (now === sha256(file.content))
    return step("keep", matchingWhy(root, path, why, held));
  // A file both hosts need, last written for the other one, is nodrail's
  // too while it holds what was written.
  const written =
    hostState(owner.state, owner.runtime)?.files[path] ??
    otherOwners(owner.state, owner.runtime, path).find(
      (other) => other.hash === now,
    )?.hash;
  if (written === undefined)
    return readAdopted(root).files[path]?.sha256 === now
      ? step("update", `${why}; ${words.adopted}`)
      : step("conflict", `${why}; ${words.other}`);
  if (written !== now)
    return step("conflict", `${why}; edited since nodrail wrote it`);
  return step("update", `${why}${words.writes}`);
}

export function goneStep(
  root: string,
  owner: Owner,
  path: string,
  hash: string,
): Step {
  const others = otherOwners(owner.state, owner.runtime, path);
  if (others.length > 0)
    return {
      path,
      action: "keep",
      why: `no longer needed here; kept for ${others.map((other) => HOST_NAMES[other.host]).join(" and ")}`,
    };
  const through = restoreThrough(root, path, hash, "no longer needed");
  if (through !== null) return through;
  return removalStep(root, path, hash, {
    edited: "no longer needed, but edited since nodrail wrote it",
    removed: "no longer needed",
  });
}

/**
 * Taking out a file nodrail wrote: nothing to do when it's gone, and kept,
 * as a conflict, when it was edited since.
 */
export function removalStep(
  root: string,
  path: string,
  hash: string,
  why: { edited: string; removed: string },
): Step {
  const disk = readBytes(root, path);
  if (disk === null) return { path, action: "keep", why: "already removed" };
  if (disk === "folder" || sha256(disk) !== hash)
    return { path, action: "conflict", why: why.edited };
  return { path, action: "remove", why: why.removed };
}

/**
 * Taking out a file nodrail wrote through an adopted link, or kept there
 * as it was: the content the file it leads to had before put back from its
 * copy, the link kept, and never removed. Null when `path` isn't an
 * adopted link leading outside the project.
 */
export function restoreThrough(
  root: string,
  path: string,
  hash: string,
  why: string,
): Step | null {
  const adopted = readAdopted(root);
  const link = adoptedLink(root, path, adopted);
  const real = adopted.files[path]?.real;
  if (link === null || !leadsOut(real)) return null;
  const how = linkWrite(root, path, adopted, "write-through");
  if (!("through" in how))
    return {
      path,
      action: "conflict",
      why: `${why}; ${"conflict" in how ? how.conflict : `your link to ${real}`}: kept as it is`,
    };
  const disk = readBytes(root, path);
  if (!Buffer.isBuffer(disk) || sha256(disk) !== hash)
    return {
      path,
      action: "conflict",
      why: `${why}, but ${real} was edited since nodrail wrote through your link: kept, yours now, with its copy from before in .nodrail/adopted`,
    };
  return {
    path,
    action: "update",
    why: wroteThrough(root, path)
      ? `${why}: the content ${real} had before apply put back; your link stays`
      : `${why}: your link and ${real} stay as they are, and nodrail lets go of them`,
    through: how.through,
  };
}

/** Each file the plan needs against the disk, then each it no longer needs. */
export function planFileSteps(
  root: string,
  owner: Owner,
  files: DesiredFile[],
) {
  const steps = files.map((file) => fileStep(root, owner, file));
  const previous = hostState(owner.state, owner.runtime)?.files ?? {};
  for (const [path, hash] of Object.entries(previous))
    if (!files.some((file) => file.path === path))
      steps.push(goneStep(root, owner, path, hash));
  return steps;
}
