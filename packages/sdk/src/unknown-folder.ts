// What a line may reach after a move whose folder can't be known
// (`cd "$(git rev-parse --show-toplevel)"`, `pushd "$D"`, `git -C "$D"`):
// each word W after it is read from an unknown folder D, as D/W. W can
// reach a protected path P only if it could name P, a folder holding P, or
// something inside a protected folder; the line is refused only for such a
// word, so `cd "$(…)" && pnpm test` runs and `cd "$(…)" && rm nodrail.yaml`
// doesn't.
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, posix, resolve, sep } from "node:path";
import { canonicalPath, isWithin } from "./paths.ts";
import type { SetupGuard } from "./rules-guard.ts";
import { shellDirectories, type UnknownFolder } from "./shell-directories.ts";

/** What the shell expands into something this can't know. */
const EXPANDS = /[$`\\*?[\]{}!]/;

/** At most this many names in protected places; past it, any word could. */
const MAX_NAMES = 20_000;

/** A word of a line, and whether it is where a command's name goes. */
type LineWord = { word: string; program: boolean };

/**
 * A line's words as the shell splits them: at whitespace and its
 * operators, with quotes, `$(…)` and backticks kept in their word. A word
 * after `;`, `&`, `|`, `(` or `)` (or first) is where a command's name goes.
 */
export function lineWords(line: string): LineWord[] {
  const words: LineWord[] = [];
  const state = {
    word: "",
    program: true,
    quote: null as string | null,
    depth: 0,
  };
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at]!;
    if (state.quote !== null || state.depth > 0) {
      inside(state, char, line[at - 1]);
    } else if (char === "'" || char === '"' || char === "`") {
      state.quote = char;
      state.word += char;
    } else if (char === "$" && line[at + 1] === "(") {
      state.depth = 1;
      state.word += "$(";
      at += 1;
    } else if (/[\s;|&<>()]/.test(char)) {
      if (state.word) words.push({ word: state.word, program: state.program });
      state.program = nextIsProgram(char, state.word !== "", state.program);
      state.word = "";
    } else state.word += char;
  }
  if (state.word) words.push({ word: state.word, program: state.program });
  return words;
}

/** A character inside quotes or `$(…)`, kept in the word. */
function inside(
  state: { word: string; quote: string | null; depth: number },
  char: string,
  before: string | undefined,
) {
  state.word += char;
  if (state.quote !== null) {
    if (char === state.quote && before !== "\\") state.quote = null;
  } else if (char === "(") state.depth += 1;
  else if (char === ")") state.depth -= 1;
}

/** Whether the word after a separator is where a command's name goes. */
function nextIsProgram(separator: string, afterWord: boolean, now: boolean) {
  // A redirection's target is a path, never a command's name.
  if (/[<>]/.test(separator)) return false;
  if (/[;|&()]/.test(separator)) return true;
  return afterWord ? false : now;
}

/**
 * Every name in the protected places, lower case: each segment of each
 * path, and every name inside a protected folder (git's loose objects
 * aside, named by their content). null when there are too many to hold.
 */
function protectedNames(paths: string[]): Set<string> | null {
  const names = new Set<string>();
  const walk = (folder: string) => {
    if (names.size > MAX_NAMES) return;
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "objects" && basename(folder) === ".git") continue;
      names.add(entry.name.toLowerCase());
      if (entry.isDirectory()) walk(join(folder, entry.name));
    }
  };
  for (const path of paths) {
    for (const segment of path.split(sep))
      if (segment) names.add(segment.toLowerCase());
    walk(path);
  }
  return names.size > MAX_NAMES ? null : names;
}

/** The path words in a word: none in a bare option, the value of `--o=v`. */
function pathWords(word: string) {
  if (!word.startsWith("-") || word === "-") return [word];
  const equals = word.indexOf("=");
  return equals < 0 ? [] : [word.slice(equals + 1)];
}

/** Whether a path word, read from an unknown folder, could reach the place. */
function risky(
  word: string,
  folderItself: boolean,
  place: { root: string; paths: string[]; names: Set<string> | null },
) {
  const plain = word.replace(/["']/g, "");
  if (!folderItself) {
    // Anything the shell expands could be anything.
    if (EXPANDS.test(word)) return true;
    // The unknown folder itself, or one above it: `.`, `..`, `x/..`.
    const up = posix.normalize(plain).replace(/^(?:\.\.\/)+/, "");
    if (/^\.*\/?$/.test(up)) return true;
    // A path from the root, or home, into the project or onto the place.
    if (/^(?:\/|~(?:\/|$))/.test(plain)) {
      const full = canonicalPath(resolve(plain.replace(/^~/, homedir())));
      if (
        isWithin(full, place.root) ||
        place.paths.some((path) => isWithin(path, full) || isWithin(full, path))
      )
        return true;
    }
    if (place.names === null) return true;
  }
  // A name a protected path, a folder holding one, or a file in one has.
  // The move's own folder word is split only at `/`: a command it runs
  // (`$(git rev-parse …)`) names no path of its own.
  return plain
    .split(folderItself ? /[/\\]+/ : /[/\\=:\s$()`{}]+/)
    .some((segment) => place.names?.has(segment.toLowerCase()) === true);
}

/**
 * The first word after a move whose folder can't be known that could
 * reach the protected place from there, or null when none could. The
 * move's own folder word may be anything (that is why it is unknown), but
 * not name a protected place by a plain segment (`"$D/.claude"`).
 */
export function unknownFolderWord(
  unknown: UnknownFolder,
  place: { root: string; paths: string[] },
): string | null {
  const words = lineWords(unknown.from)
    // A command's name is looked up on PATH, not read from the folder.
    .filter(
      ({ word, program }, index) =>
        index === 0 || !program || /[/\\]/.test(word),
    )
    .map(({ word }) => word);
  const names = protectedNames(place.paths);
  const at = { ...place, names };
  // The move's folder: the value of `--o=v`, else its first word that
  // isn't an option (`cd -P "$D"`); `popd` and a bare `cd` name none.
  const own = words[0]!;
  const folderAt = own.includes("=")
    ? 0
    : /^(?:cd|pushd)$|^-/.test(own)
      ? words.findIndex((word, index) => index > 0 && !/^-./.test(word))
      : -1;
  for (const [index, word] of words.entries()) {
    if (index === 0 && !own.includes("=")) continue;
    for (const path of pathWords(word))
      if (risky(path, index === folderAt, at)) return path;
  }
  return null;
}

/**
 * After a move whose folder can't be known, the first word that could
 * reach the setup or the guard's roots from there, or null.
 */
export function setupUnknownWord(unknown: UnknownFolder, guard: SetupGuard) {
  return unknownFolderWord(unknown, {
    root: guard.root,
    paths: [...new Set([...guard.paths, ...(guard.roots ?? [])])],
  });
}

/** A line that moves where the hook can't follow, onto the setup. */
export function movedRefusal(command: string, cwd: string, setup: SetupGuard) {
  const moved = shellDirectories(command, cwd).unknown;
  const reaches = moved && setupUnknownWord(moved, setup);
  return moved && reaches
    ? `Nodrail: this command changes folder by ${moved.move}, and the hook can't tell before it runs which folder its paths are in; from there ${reaches} could name the setup, so it is denied. Use cd with a plain path, or run the command from the folder it is for.`
    : null;
}
