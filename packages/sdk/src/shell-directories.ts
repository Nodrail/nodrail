// The folders a shell line's words may be read from. A path in a command is
// relative to the folder the shell is in when it runs, and a line can move
// before it gets there: `cd .. && rm nodrail.yaml`, `git -C .. rm x`,
// `env -C ..`, `make -C ..`. The guards read each word from every folder the
// line could be in; after a move whose folder can't be known they judge
// what follows by what it could reach from anywhere (unknown-folder.ts).
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import native from "node:path";
import { makesLink } from "./commands.ts";
import { git } from "./run-key.ts";
import { fromRoot, shellPath, type PlatformPath } from "./shell-path.ts";
import { lineMoves, MAX_MOVES, type Move } from "./shell-moves.ts";

/**
 * After a move whose folder can't be known: its name, the path words that
 * may be read from that folder, and the pieces of what names the folder
 * (its folder word, the line's assignments) that could point at a place.
 */
export type UnknownFolder = { move: string; words: string[]; pieces: string[] };

/** Where a line runs from, and the first move whose folder can't be known. */
export type Directories = { folders: string[]; unknown: UnknownFolder | null };

/** At most this many folders, or moves; a line with more could be anywhere. */
const MAX_FOLDERS = 32;

/** A line that can run a part more than once, or later than written. */
const REPEATS = /\b(?:for|while|until|select|function)\b|\(\s*\)\s*\{/;

/** What the line sets of a variable (`X=`, `X+=`, `export X`, `read X`, `unset X`): any bare mention. */
const sets = (line: string, name: string, flags = "") =>
  new RegExp(`(?:^|[^$\\w{])${name}\\b`, flags).test(line);

/** The platform's paths, and the home folder `$HOME` and `~` name there. */
export type Platform = { flavor: PlatformPath; home: string };

/** What a move's folder word resolves to with the line's context. */
export type Context = {
  cwd: string;
  platform: Platform;
  /** The line sets HOME, PWD or CDPATH, or CDPATH is set around it. */
  home: boolean;
  pwd: boolean;
  cdpath: boolean;
  links: boolean;
  top: () => string | null;
};

const TOP_LEVEL =
  /^(?:"\$\(\s*git\s+rev-parse\s+--show-toplevel\s*\)"|\$\(\s*git\s+rev-parse\s+--show-toplevel\s*\)|`\s*git\s+rev-parse\s+--show-toplevel\s*`)/;

const PWD = /^(?:"\$PWD"|"\$\{PWD\}"|\$PWD(?!\w)|\$\{PWD\})/;
const HOME = /^(?:"\$HOME"|"\$\{HOME\}"|\$HOME(?!\w)|\$\{HOME\}|~(?=\/|$))/;

/**
 * A folder word split into the folder an idiom at its start names, if
 * any, and the rest as written. The folder is a value, as the shell's
 * expansion is: never read again for quotes or escapes, so a Windows
 * home's `\` stays a separator. Null when the idiom's value can't be known.
 */
function known(
  word: string,
  context: Context,
): { folder: string; rest: string } | null {
  const idiom = (match: RegExpExecArray, folder: string | null) =>
    folder === null ? null : { folder, rest: word.slice(match[0].length) };
  const top = TOP_LEVEL.exec(word);
  if (top) return idiom(top, context.top());
  const pwd = PWD.exec(word);
  if (pwd) return idiom(pwd, context.pwd ? null : context.cwd);
  const home = HOME.exec(word);
  if (home) return idiom(home, context.home ? null : context.platform.home);
  return { folder: "", rest: word };
}

/** The folder a move's word names, or null when it can't be known. */
export function folderOf(move: Move, context: Context): string | null {
  if (move.folders.length === 0)
    return move.name === "cd" && !context.home ? context.platform.home : null;
  if (move.folders.length > 1 || move.unknown) return null;
  const word = known(move.folders[0]!, context);
  if (word === null || expandsIn(word.rest)) return null;
  const plain = unquoteFolder(word.rest);
  if (word.folder) return word.folder + plain;
  if (plain === "" || /^[-+]/.test(plain)) return null;
  // CDPATH may send `cd name` anywhere it lists.
  if (move.cd && context.cdpath && !/^(?:\.\.?(?:\/|$)|\/)/.test(plain))
    return null;
  return plain;
}

/**
 * Every folder the targets reach from `cwd`, each from every folder before
 * it, in order; in a line that loops, again until no new folder comes.
 * null past the limit.
 */
function reachAll(targets: string[], context: Context, again: boolean) {
  const folders = new Set([context.cwd]);
  const order = again ? [...new Set(targets)] : targets;
  const reach = (target: string, from: string) =>
    shellPath(target, from, context.platform.flavor)!;
  for (let size = 0; order.length > 0 && size !== folders.size;) {
    size = folders.size;
    for (const target of order)
      for (const folder of fromRoot(target, context.platform.flavor)
        ? [reach(target, context.cwd)]
        : [...folders].map((from) => reach(target, from))) {
        folders.add(folder);
        if (folders.size > MAX_FOLDERS) return null;
      }
    if (!again) break;
  }
  return [...folders];
}

/**
 * The folders a shell line's words may be read from: `cwd`, and every
 * folder a `cd` or a folder option in it names, from each folder before it.
 * A line that loops or defines a function is followed until no new folder
 * comes. `unknown` is the first move whose folder can't be known (a
 * variable, `-`, `~user`, `$(…)` other than the repository's top level,
 * `pushd`/`popd` stacks, CDPATH, HOME or PWD set on the line, a link made
 * on the line, a path from `/` in Git Bash on Windows other than a drive's,
 * more than 32 folders or moves), with what follows it. `platform` is
 * the machine's paths and home; tests pass `win32` and a Windows home to
 * read a line as Windows would.
 */
export function shellDirectories(
  line: string,
  cwd: string,
  platform: Platform = { flavor: native, home: homedir() },
): Directories {
  const { flavor, home } = platform;
  if (
    memo?.line === line &&
    memo.cwd === cwd &&
    memo.platform.flavor === flavor &&
    memo.platform.home === home
  )
    return memo.result;
  const result = directories(line, cwd, platform);
  memo = { line, cwd, platform, result };
  return result;
}

/** The last line read: the hook asks for it from more than one guard. */
let memo: {
  line: string;
  cwd: string;
  platform: Platform;
  result: Directories;
} | null = null;

function directories(
  line: string,
  cwd: string,
  platform: Platform,
): Directories {
  const { moves, after, pieces } = lineMoves(line);
  const unknown = (move: Move) => ({
    folders: [cwd],
    unknown: {
      move: move.name,
      words: after(move),
      pieces: [...pieces, ...move.folders],
    },
  });
  // More moves than folders could be anywhere: judged before reading any.
  if (moves.length > MAX_MOVES) return unknown(moves[0]!);
  const context = lineContext(line, cwd, platform);
  const targets = moves.map((move) => knownTarget(move, context));
  const first = targets.indexOf(null);
  const folders = reachAll(
    targets.filter((target) => target !== null),
    context,
    REPEATS.test(line),
  );
  if (first >= 0)
    return { ...unknown(moves[first]!), folders: folders ?? [cwd] };
  if (folders === null) return unknown(moves[0]!);
  return { folders, unknown: null };
}

/** What the line itself says about where its moves go. */
function lineContext(line: string, cwd: string, platform: Platform): Context {
  let top: string | null | undefined;
  return {
    cwd,
    platform,
    home: sets(line, "HOME"),
    pwd: sets(line, "PWD"),
    cdpath: sets(line, "CDPATH", "i") || Boolean(process.env.CDPATH),
    links: lineLinks(line),
    top: () => (top ??= git(cwd, ["rev-parse", "--show-toplevel"]) || null),
  };
}

/** A move's folder, or null when it can't be known. */
function knownTarget(move: Move, context: Context) {
  const folder = folderOf(move, context);
  if (folder === null) return null;
  const full = shellPath(folder, context.cwd, context.platform.flavor);
  // A link made on the line doesn't exist yet when it is judged.
  if (full === null || (context.links && !existsSync(full))) return null;
  return folder;
}

/** Whether the line makes a link (`ln`, `link`, `cp -s`) anywhere. */
const lineLinks = (line: string) =>
  /(?:^|[\s;&|(])(?:ln|link|cp)\b/.test(line) &&
  line.split(/[;&|\n()]+/).some((part) => makesLink(part.trim().split(/\s+/)));

/** Whether a folder word, idioms put in, still expands. */
const expandsIn = (word: string) =>
  /[$`*?[{]|^~/.test(word.replace(/'[^']*'/g, ""));

/** A folder word's text, quotes and escapes taken out. */
const unquoteFolder = (word: string) =>
  word.replace(/'([^']*)'|"([^"]*)"|\\(.)/g, (_all, a, b, c) =>
    String(a ?? b ?? c),
  );
