import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { CliError } from "../io.ts";

/**
 * Reading what `nodrail import` is pointed at, and nothing beside it. A
 * link is followed only when its real path, the whole chain resolved,
 * stays inside a root being read: the project, or the folder import was
 * pointed at. A link that leads out, round in a loop, or to anything but
 * a file or folder is refused, naming the link and where it leads. Every
 * file is bounded in count and size.
 */

/** The real paths links may lead into. */
export type Roots = readonly string[];

/** Whether a real path is a root or inside one. */
export function within(real: string, roots: Roots) {
  return roots.some((root) => {
    const inside = relative(root, real);
    return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
  });
}

/** A folder's real path, as a root links may lead into. */
export const realRoot = (folder: string) => realpathSync(folder);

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

/**
 * Where a link leads, its whole chain resolved, when that stays inside the
 * roots; else why it is refused.
 */
function followLink(full: string, roots: Roots) {
  const target = readlinkSync(full);
  let real: string;
  try {
    real = realpathSync(full);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP")
      throw new CliError(
        `${full} is a link to ${target}, which leads round in a loop. nodrail import stops.`,
      );
    if (code === "ENOENT" || code === "ENOTDIR")
      throw new CliError(
        `${full} is a link to ${target}, where nothing is. Fix or remove the link.`,
      );
    throw error;
  }
  if (!within(real, roots))
    throw new CliError(
      `${full} is a link to ${target}, which leads outside the project${roots.length > 1 ? " and the folder import was pointed at" : ""}. nodrail import follows a link only inside them: point it at the real folder or file.`,
    );
  const stat = statSync(real);
  if (stat.isDirectory()) return "folder" as const;
  if (stat.isFile()) return "file" as const;
  throw new CliError(
    `${full} is a link to ${target}, which is neither a file nor a folder. nodrail import stops.`,
  );
}

/**
 * What is at a path, following a link only into the roots: null when
 * nothing is there, or something other than a file or folder.
 */
export function kindAt(full: string, roots: Roots): "file" | "folder" | null {
  let stat;
  try {
    stat = lstatSync(full);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  if (stat.isSymbolicLink()) return followLink(full, roots);
  if (stat.isDirectory()) return "folder";
  if (stat.isFile()) return "file";
  return null;
}

/** One file's bytes, bounded, read from where its links lead. */
export function readSource(
  full: string,
  shown: string,
  roots: Roots,
): SourceFile {
  if (kindAt(full, roots) !== "file")
    throw new CliError(`${shown} isn't a file.`);
  const content = readFileSync(realpathSync(full));
  if (content.length > MAX_BYTES)
    throw new CliError(
      `${shown} is over 1 MB; nodrail import skips nothing quietly, so it stops.`,
    );
  return { full, shown, content };
}

/**
 * Every file under a folder, by path relative to it. A link inside is
 * followed only into the roots, and a folder reached twice is a loop.
 */
export function walk(folder: string, roots: Roots): string[] {
  const found: string[] = [];
  const folders = new Set<string>();
  const visit = (relativePath: string) => {
    const full = relativePath ? join(folder, relativePath) : folder;
    const real = realpathSync(full);
    if (folders.has(real))
      throw new CliError(
        `${full} leads back to ${real}, a folder already read: a link loop. nodrail import stops.`,
      );
    folders.add(real);
    for (const entry of readdirSync(full).sort()) {
      const inside = relativePath ? `${relativePath}/${entry}` : entry;
      const kind = kindAt(join(folder, inside), roots);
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
 * Relative paths are from `cwd`. What it names is a root of its own; a
 * link named itself is followed only into `roots`. Returns the roots its
 * files may be read from.
 */
export function pointedFiles(path: string, cwd: string, roots: Roots) {
  const parts = path.split(/[/\\]/);
  const first = parts.findIndex((part) => GLOB.test(part));
  if (first < 0) {
    const full = resolve(cwd, path);
    const kind = kindAt(full, roots);
    if (kind === null) throw new CliError(`${path}: nothing is there.`);
    if (kind === "file")
      return { base: resolve(full, ".."), files: [full], roots };
    const inside = [...roots, realpathSync(full)];
    return {
      base: full,
      files: walk(full, inside).map((file) => join(full, file)),
      roots: inside,
    };
  }
  const base = resolve(cwd, parts.slice(0, first).join("/") || ".");
  if (kindAt(base, roots) !== "folder")
    throw new CliError(`${path}: ${base} isn't a folder.`);
  const pattern = globPattern(parts.slice(first).join("/"));
  const inside = [...roots, realpathSync(base)];
  return {
    base,
    files: walk(base, inside)
      .filter((file) => pattern.test(file))
      .map((file) => join(base, file)),
    roots: inside,
  };
}
