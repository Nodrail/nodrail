// What a line may reach after a move whose folder can't be known
// (`cd "$D"`, `pushd "$(…)"`, `git -C "$D"`): each word W after it is read
// from an unknown folder D, as D/W. W can reach a protected path P only if
// it could name P, a folder holding P, or a path in P, so the line is
// refused only for a word that could: one that is `.` or `..`, one the
// shell expands, one with a segment a protected path has, or a path from
// the root or home onto a protected place. `cd "$D" && pnpm test` runs;
// `cd "$D" && rm nodrail.yaml` doesn't.
import { homedir } from "node:os";
import native, { posix, win32 } from "node:path";
import { canonicalPath, isWithin } from "./paths.ts";
import type { SetupGuard } from "./rules-guard.ts";
import { expands, unquote } from "./shell-lexer.ts";
import { shellDirectories, type UnknownFolder } from "./shell-directories.ts";
import { fromRoot, shellPath, type PlatformPath } from "./shell-path.ts";

/** A protected place: its project folder and its paths. */
export type Place = { root: string; paths: string[] };

/**
 * Every segment of every protected path, lower case: from a folder it
 * can't know, the hook can't know the disk's case either, so a word that
 * matches but for case is judged as if it named the path.
 */
const segmentsOf = (paths: string[], flavor: PlatformPath) =>
  new Set(
    paths.flatMap((path) =>
      path
        .split(flavor === win32 ? /[\\/]/ : "/")
        .filter(Boolean)
        .map((segment) => segment.toLowerCase()),
    ),
  );

/** `.`, `..`, `../..`, `x/..`: the unknown folder itself or one above. */
function climbs(word: string) {
  const up = posix
    .normalize(word.replace(/\\/g, "/"))
    .replace(/^(?:\.\.\/)+/, "");
  return /^\.*\/?$/.test(up);
}

/**
 * A path from the root, a drive or home that names, holds or is in a
 * protected path. A Windows path from `/` that only Git Bash's mounts
 * place is judged by its segments alone.
 */
function ontoPlace(word: string, place: Place, flavor: PlatformPath) {
  const path = /^~(?=$|\/)/.test(word) ? homedir() + word.slice(1) : word;
  if (!fromRoot(path, flavor)) return false;
  const resolved = shellPath(path, place.root, flavor);
  if (resolved === null) return false;
  const full = flavor === native ? canonicalPath(resolved) : resolved;
  return place.paths.some(
    (protectedPath) =>
      isWithin(protectedPath, full, flavor) ||
      isWithin(full, protectedPath, flavor),
  );
}

/** The path words in a word: none in a bare option, the value of `--o=v`. */
function pathWord(word: string) {
  if (!word.startsWith("-") || word === "-") return word;
  const equals = word.indexOf("=");
  return equals < 0 ? null : word.slice(equals + 1);
}

/** Whether a word, read from an unknown folder, could reach the place. */
function riskyWord(
  word: string,
  place: Place,
  segments: Set<string>,
  flavor: PlatformPath,
) {
  if (expands(word)) return true;
  const plain = unquote(word);
  return (
    climbs(plain) ||
    ontoPlace(plain, place, flavor) ||
    plain
      .split(/[/\\=:]+/)
      .some((segment) => segments.has(segment.toLowerCase()))
  );
}

/**
 * Whether a folder word or an assigned value could point at the place:
 * a literal piece of it that climbs or that a protected path has. What a
 * command in it runs (`$(git …)`) names no path of its own.
 */
function riskyPiece(text: string, segments: Set<string>) {
  return text
    .replace(/(?:\$\(|`)\s*[^\s)`]+/g, " ")
    .split(/[/\\\s$(){}`'"=:,;]+/)
    .filter(Boolean)
    .some(
      (piece) => /^\.\.?$/.test(piece) || segments.has(piece.toLowerCase()),
    );
}

/**
 * The first word after a move whose folder can't be known that could
 * reach the protected place from there, or null when none could. The
 * move's own folder words, and every value the line assigns, are checked
 * for what they name literally (`"$D/.claude"`, `D=$PWD/../agents`).
 */
export function unknownFolderWord(
  unknown: UnknownFolder,
  place: Place,
  flavor: PlatformPath = native,
): string | null {
  const segments = segmentsOf(place.paths, flavor);
  const piece = unknown.pieces.find((text) => riskyPiece(text, segments));
  if (piece !== undefined) return piece;
  for (const word of unknown.words) {
    const path = pathWord(word);
    if (path !== null && riskyWord(path, place, segments, flavor)) return path;
  }
  return null;
}

/** The setup guard's protected paths and roots, as a place. */
export const setupPlace = (guard: SetupGuard): Place => ({
  root: guard.root,
  paths: [...new Set([...guard.paths, ...(guard.roots ?? [])])],
});

/**
 * After a move whose folder can't be known, the first word that could
 * reach the setup or the guard's roots from there, or null.
 */
export const setupUnknownWord = (unknown: UnknownFolder, guard: SetupGuard) =>
  unknownFolderWord(unknown, setupPlace(guard));

/** A line that moves where the hook can't follow, onto the setup. */
export function movedRefusal(command: string, cwd: string, setup: SetupGuard) {
  const moved = shellDirectories(command, cwd).unknown;
  const reaches = moved && setupUnknownWord(moved, setup);
  return moved && reaches
    ? `Nodrail: this command changes folder by ${moved.move}, and the hook can't tell before it runs which folder its paths are in; from there ${reaches} could name the setup, so it is denied. Use cd with a plain path, or run the command from the folder it is for.`
    : null;
}
