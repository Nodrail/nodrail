// Where a shell line changes folder: `cd`, `pushd`, `popd` (by their name
// however it is quoted, `c\d`, `"c"d`, `$'cd'`), an option that runs a
// program elsewhere (`git -C`, `env --chdir`, `sudo -D`), a command name
// the shell expands (`$(echo cd)`, `${X:-cd}`), and zsh's AUTO_CD. Each
// with the words that name its folder, read from its own simple command.
import { basename } from "node:path";
import {
  expands,
  shellCommands,
  unquote,
  type ShellCommand,
} from "./shell-lexer.ts";

/** A move: its name, its folder words, and where it is on the line. */
export type Move = {
  name: string;
  folders: string[];
  /** Its folder can't be known whatever its words say. */
  unknown: boolean;
  /** `cd` or `pushd`, which CDPATH can send elsewhere. */
  cd: boolean;
  command: number;
  /** The words of its own command that run where it went. */
  own: () => string[];
};

const NAMES = new Set(["cd", "pushd", "popd"]);
/** More moves than this, and where a line runs can't be followed. */
export const MAX_MOVES = 32;
/** `cd`'s own options: bash's `-L -P -e -@`, zsh's `-q -s`. */
const CD_OPTION = /^-[LPe@qs]+$/;
/** Options whose value is a folder the program runs in or reads from. */
const FOLDER_OPTIONS = new Set([
  "-C",
  "-chdir",
  "--chdir",
  "--directory",
  "--dir",
  "--cwd",
  "--prefix",
  "--git-dir",
  "--work-tree",
]);
const FOLDER_OPTION_VALUE =
  /^(-chdir|--chdir|--directory|--dir|--cwd|--prefix|--git-dir|--work-tree)=(.*)$/s;
/** Programs that run text as shell commands: their quoted words are lines. */
const SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "eval",
  "su",
  "script",
]);
/** Words before a command's name that aren't it. */
const PREFIX = new Set([
  "!",
  "{",
  "}",
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "time",
  "command",
  "builtin",
  "exec",
  "nohup",
  "noglob",
]);
const ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;

/** Where a command's name is: after its assignments and keywords. */
export function nameAt(words: string[]) {
  return words.findIndex(
    (word) => !ASSIGNMENT.test(word) && !PREFIX.has(unquote(word)),
  );
}

/** The line's commands, and the quoted lines a shell on it would run. */
function allCommands(line: string, depth = 0): ShellCommand[] {
  const commands = shellCommands(line);
  if (depth >= 2) return commands;
  const shell = commands.some(({ words }) =>
    words.some((word) => SHELLS.has(basename(unquote(word)))),
  );
  if (!shell) return commands;
  const inner = commands.flatMap(({ words }) =>
    words
      .filter((word) => /['"]/.test(word) && /[\s;]/.test(unquote(word)))
      .flatMap((word) => allCommands(unquote(word), depth + 1)),
  );
  return [...commands, ...inner];
}

/** A `cd`, `pushd` or `popd` at `at`, with its folder words. */
function moveAt(words: string[], at: number, command: number): Move {
  const name = unquote(words[at]!);
  let next = at + 1;
  while (next < words.length && CD_OPTION.test(unquote(words[next]!)))
    next += 1;
  if (unquote(words[next] ?? "") === "--") next += 1;
  const folders = words.slice(next);
  return {
    name,
    folders,
    unknown: name === "popd" || (name === "pushd" && folders.length === 0),
    cd: true,
    command,
    own: () => [],
  };
}

/** A folder option at `at` (`-C dir`, `-Cdir`, `--chdir=dir`), or null. */
function optionAt(
  words: string[],
  at: number,
  where: { command: number; name: number },
): Move | null {
  const { command, name: named } = where;
  const word = unquote(words[at]!);
  const program = basename(unquote(words[named] ?? ""));
  // The program's other words are read from the option's folder.
  const move = (name: string, value: string | undefined, width: number) => ({
    name,
    folders: value === undefined ? [] : [value],
    unknown: value === undefined,
    cd: false,
    command,
    own: () =>
      words.filter(
        (_word, index) => index > named && (index < at || index >= at + width),
      ),
  });
  if (FOLDER_OPTIONS.has(word) || (word === "-D" && program === "sudo"))
    return move(word, words[at + 1], 2);
  const valued = FOLDER_OPTION_VALUE.exec(words[at]!);
  if (valued) return move(valued[1]!, valued[2], 1);
  if (/^-C./s.test(words[at]!)) return move("-C", words[at]!.slice(2), 1);
  return null;
}

/** The moves of one simple command. */
function commandMoves(words: string[], command: number): Move[] {
  const moves: Move[] = [];
  const name = nameAt(words);
  // A command name the shell expands could be `cd` or anything.
  if (name >= 0 && expands(words[name]!) && /[$`{]/.test(words[name]!))
    moves.push({
      name: words[name]!,
      folders: [words[name]!],
      unknown: true,
      cd: true,
      command,
      own: () => words.slice(name + 1),
    });
  for (let at = 0; at < words.length; at += 1) {
    if (NAMES.has(unquote(words[at]!)) && !expands(words[at]!)) {
      moves.push(moveAt(words, at, command));
      break;
    }
    const option = optionAt(words, at, { command, name });
    if (option) moves.push(option);
    // Past the limit the line is judged as moving anywhere: no need for more.
    if (moves.length > MAX_MOVES) break;
  }
  return moves;
}

/**
 * A line's moves in order; the words after a move, which run where it
 * went; and the values the line assigns, which a folder word may use.
 */
export function lineMoves(line: string) {
  const commands = allCommands(line);
  const moves = commands.flatMap(({ words }, index) =>
    commandMoves(words, index),
  );
  // zsh runs a folder's name as `cd` to it.
  if (/auto_?cd/i.test(line))
    moves.unshift({
      name: "AUTO_CD",
      folders: [],
      unknown: true,
      cd: true,
      command: 0,
      own: () => commands[0]?.words ?? [],
    });
  const pieces = commands.flatMap(({ words }) =>
    words
      .filter((word) => ASSIGNMENT.test(word))
      .map((word) => word.slice(word.indexOf("=") + 1)),
  );
  const after = (move: Move) =>
    commands
      .slice(move.command)
      .flatMap(({ words, redirects }, index) => [
        ...(index === 0
          ? move.own()
          : words.filter(
              (word, at) => at !== nameAt(words) || /[/\\$`{]/.test(word),
            )),
        ...redirects,
      ]);
  return { moves, after, pieces };
}
