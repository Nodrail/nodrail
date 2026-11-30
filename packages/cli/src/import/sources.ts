import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { CliError } from "../io.ts";

/**
 * Reading what `nodrail import` is pointed at, and nothing beside it: a
 * folder is walked without following a link, a link anywhere is refused,
 * and every file is bounded in count and size.
 */

export const MAX_FILES = 2000;
export const MAX_BYTES = 1_000_000;

/** A file read from a source, by its full path and as shown to the person. */
export type SourceFile = { full: string; shown: string; content: Buffer };

/** How a path is shown: from the project when inside it, else from home. */
export function showPath(full: string, root: string, home: string) {
  const inProject = relative(root, full);
  if (inProject && !inProject.startsWith("..") && !isAbsolute(inProject))
    return inProject.split(sep).join("/");
  if (inProject === "") return ".";
  const inHome = relative(home, full);
  if (inHome && !inHome.startsWith("..") && !isAbsolute(inHome))
    return `~/${inHome.split(sep).join("/")}`;
  return full;
}

/** What is at a path, refusing a link: null when nothing is there. */
export function kindAt(full: string): "file" | "folder" | null {
  let stat;
  try {
    stat = lstatSync(full);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  if (stat.isSymbolicLink())
    throw new CliError(
      `${full} is a link. nodrail import follows no links: point it at the real folder or file.`,
    );
  if (stat.isDirectory()) return "folder";
  if (stat.isFile()) return "file";
  return null;
}

/** One file's bytes, bounded. */
export function readSource(full: string, shown: string): SourceFile {
  if (kindAt(full) !== "file") throw new CliError(`${shown} isn't a file.`);
  const content = readFileSync(full);
  if (content.length > MAX_BYTES)
    throw new CliError(
      `${shown} is over 1 MB; nodrail import skips nothing quietly, so it stops.`,
    );
  return { full, shown, content };
}

/**
 * Every file under a folder, by path relative to it, without following
 * links: a link inside is refused, never read through.
 */
export function walk(folder: string): string[] {
  const found: string[] = [];
  const visit = (relativePath: string) => {
    const full = relativePath ? join(folder, relativePath) : folder;
    for (const entry of readdirSync(full).sort()) {
      const inside = relativePath ? `${relativePath}/${entry}` : entry;
      const kind = kindAt(join(folder, inside));
      if (kind === "folder") visit(inside);
      else if (kind === "file") found.push(inside);
      if (found.length > MAX_FILES)
        throw new CliError(
          `${folder} holds over ${MAX_FILES} files. Point nodrail import at a smaller folder.`,
        );
    }
  };
  visit("");
  return found;
}

const GLOB = /[*?[\]{}]/;

/** A glob as a regular expression: `**` any folders, `*` and `?` within one. */
function globPattern(glob: string) {
  let pattern = "";
  for (let at = 0; at < glob.length; at++) {
    const char = glob[at]!;
    if (char === "*" && glob[at + 1] === "*") {
      at++;
      if (glob[at + 1] === "/") {
        at++;
        pattern += "(?:.*/)?";
      } else pattern += ".*";
    } else if (char === "*") pattern += "[^/]*";
    else if (char === "?") pattern += "[^/]";
    else if (/[{}[\]]/.test(char))
      throw new CliError(
        `${glob}: nodrail import takes *, ** and ? in a path, not ${char}.`,
      );
    else pattern += char.replace(/[.+^$()|\\]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`);
}

/**
 * The files a pointed path names: the file itself, every file in a
 * folder, or each file a glob matches under its fixed leading folders.
 * Relative paths are from `cwd`.
 */
export function pointedFiles(path: string, cwd: string) {
  const parts = path.split(/[/\\]/);
  const first = parts.findIndex((part) => GLOB.test(part));
  if (first < 0) {
    const full = resolve(cwd, path);
    const kind = kindAt(full);
    if (kind === null) throw new CliError(`${path}: nothing is there.`);
    return kind === "file"
      ? { base: resolve(full, ".."), files: [full] }
      : { base: full, files: walk(full).map((file) => join(full, file)) };
  }
  const base = resolve(cwd, parts.slice(0, first).join("/") || ".");
  if (kindAt(base) !== "folder")
    throw new CliError(`${path}: ${base} isn't a folder.`);
  const pattern = globPattern(parts.slice(first).join("/"));
  return {
    base,
    files: walk(base)
      .filter((file) => pattern.test(file))
      .map((file) => join(base, file)),
  };
}
