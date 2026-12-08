// The folders a shell line's words may be read from. A path in a command is
// relative to the folder the shell is in when it runs, and a line can move
// before it gets there: `cd .. && rm nodrail.yaml`, `git -C .. rm x`,
// `env -C ..`, `make -C ..`. The guards read each word from every folder the
// line could be in, and refuse a line whose folder they can't know.
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

/**
 * A move whose folder can't be known before the line runs: its name, and
 * the line from it on, whose words may be read from that folder.
 */
export type UnknownFolder = { move: string; from: string };

/** Where a line runs from, and the first move whose folder can't be known. */
export type Directories = { folders: string[]; unknown: UnknownFolder | null };

/** Commands that change the shell's folder; `pushd`/`popd` keep a stack. */
const MOVE_NAMES = new Set(["cd", "pushd", "popd"]);

const MOVES = /(?:^|[\s;|&(){}!`'"])(cd|pushd|popd)(?=$|[\s;|&(){}<>`'"])/g;

/**
 * Options that run a program, or read its paths, from another folder:
 * `git -C`, `--git-dir`, `--work-tree`, `env -C`/`--chdir`, `make -C`/
 * `--directory`, `tar -C`, `pnpm -C`/`--dir`, `npm --prefix`, `--cwd`,
 * `terraform -chdir`. Some programs mean something else by them
 * (`grep -C 3`); reading words from one folder more only refuses more.
 */
const DIRECTORY_OPTIONS =
  /(?:^|\s)(-C|-chdir|--chdir|--directory|--dir|--cwd|--prefix|--git-dir|--work-tree)(?=[=\s])[=\s]+/g;

/** A line that can run a part more than once, or later than written. */
const REPEATS = /\b(?:for|while|until|select|function)\b|\(\s*\)\s*\{/;

/** At most this many folders; a line reaching more could be anywhere. */
const MAX_FOLDERS = 32;

/** What the shell reads to know where `cd` goes. */
const MOVING_VARIABLES = /\b(?:CDPATH|HOME|OLDPWD|PWD)=/;

/** A word that ends at whitespace or shell punctuation. */
const SEPARATOR = /[\s;|&<>()]/;

/**
 * One piece of an argument at `at`: a quoted string, or one plain
 * character; false when the shell would expand it.
 */
function quoted(line: string, at: number) {
  const char = line[at]!;
  if (char === "'" || char === '"') {
    const close = line.indexOf(char, at + 1);
    if (close < 0) return false;
    const text = line.slice(at + 1, close);
    if (char === '"' && /[$`\\]/.test(text)) return false;
    return { text, end: close + 1 };
  }
  if (/[$`\\*?[\]{}!]/.test(char)) return false;
  return { text: char, end: at + 1 };
}

/**
 * The argument at `at` as the shell would read it, when it is plain text;
 * `null` when it has none (`cd` alone), and `false` when the shell would
 * expand it into something this can't know: a variable, a substitution,
 * an escape, a wildcard, brace expansion or `~user`.
 */
function argument(
  line: string,
  at: number,
): { text: string | null; end: number } | false {
  let start = at;
  while (start < line.length && /[ \t]/.test(line[start]!)) start += 1;
  if (start >= line.length || SEPARATOR.test(line[start]!))
    return { text: null, end: start };
  let text = "";
  let end = start;
  while (end < line.length && !SEPARATOR.test(line[end]!)) {
    const piece = quoted(line, end);
    if (piece === false) return false;
    text += piece.text;
    end = piece.end;
  }
  // Only an unquoted `~` is the home folder; `"~"` is a folder named so.
  if (line[start] === "~") {
    if (text !== "~" && !text.startsWith("~/")) return false;
    text = homedir() + text.slice(1);
  }
  return { text, end };
}

/** A folder a move or option names, or false when it can't be known. */
function moveTarget(line: string, match: RegExpExecArray) {
  const command = match[1]!;
  if (command === "pushd" || command === "popd") return false;
  let at = match.index + match[0].length;
  for (;;) {
    const read = argument(line, at);
    if (read === false) return false;
    if (read.text === null) return command === "cd" ? homedir() : false;
    // `cd -P dir`, `cd -L dir`, `cd -- dir`; `cd -` is the last folder.
    if (/^-[PLe@]+$|^--$/.test(read.text)) {
      at = read.end;
      continue;
    }
    if (read.text === "" || read.text.startsWith("-")) return false;
    return read.text;
  }
}

/** Every folder a target reaches from the folders the line is in so far. */
function reach(folders: Set<string>, target: string) {
  if (isAbsolute(target)) return [resolve(target)];
  return [...folders].map((folder) => resolve(folder, target));
}

/** The line from a move on, starting at the move's own word. */
const fromMove = (line: string, match: RegExpExecArray) => ({
  move: match[1]!,
  at: match.index + match[0].indexOf(match[1]!),
});

/**
 * The folders a shell line's words may be read from: `cwd`, and every
 * folder a `cd` or a folder option in it names, from each folder before it.
 * A line that loops or defines a function is followed until no new folder
 * comes. `unknown` is the first move whose folder can't be known statically
 * (a variable, `-`, `~user`, a substitution, `pushd`, `popd`, CDPATH or HOME
 * set on the line, or a line reaching too many folders), with the line from
 * it on: what follows it may run anywhere, so `unknownFolderWord` judges it.
 */
export function shellDirectories(line: string, cwd: string): Directories {
  const { targets, unknown, first } = readMoves(line);
  const folders = reachAll(targets, cwd, REPEATS.test(line));
  // Past the limit the line could be anywhere: from its first move on.
  if (folders === null && first) unknown.push(first);
  const earliest = unknown.sort((a, b) => a.at - b.at)[0];
  return {
    folders: folders ?? [cwd],
    unknown: earliest
      ? { move: earliest.move, from: line.slice(earliest.at) }
      : null,
  };
}

/** The folders a line's moves name, and those it can't know. */
function readMoves(line: string) {
  const targets: string[] = [];
  const unknown: { move: string; at: number }[] = [];
  const moves = [
    ...line.matchAll(MOVES),
    ...line.matchAll(DIRECTORY_OPTIONS),
  ].map((match) => ({ match, ...fromMove(line, match) }));
  for (const { match, move, at } of moves) {
    const target = MOVE_NAMES.has(move)
      ? moveTarget(line, match)
      : optionTarget(line, match);
    if (target === false) unknown.push({ move, at });
    else targets.push(target);
  }
  const first = moves.sort((a, b) => a.at - b.at)[0];
  // Where `cd` goes, when the line itself sets what it reads.
  if (moves.some(({ move }) => move === "cd") && MOVING_VARIABLES.test(line))
    unknown.push(first!);
  return { targets, unknown, first };
}

/** A folder option's value, or false when it can't be known. */
function optionTarget(line: string, match: RegExpExecArray) {
  const read = argument(line, match.index + match[0].length);
  return read === false || !read.text ? false : read.text;
}

/** Every folder the targets reach from `cwd`; null past the limit. */
function reachAll(targets: string[], cwd: string, again: boolean) {
  const folders = new Set([cwd]);
  for (let size = 0; targets.length > 0 && size !== folders.size;) {
    size = folders.size;
    for (const target of targets)
      for (const folder of reach(folders, target)) folders.add(folder);
    if (folders.size > MAX_FOLDERS) return null;
    if (!again) break;
  }
  return [...folders];
}
