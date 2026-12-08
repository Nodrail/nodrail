// The shell line as the guards read it: simple commands, their words with
// quotes and substitutions kept whole, and redirections set apart.
import { expect, test } from "vitest";
import { expands, shellCommands, unquote } from "../src/shell-lexer.ts";

test("splits commands at operators and newlines, not inside quotes", () => {
  expect(
    shellCommands(
      `cd "$(git rev-parse --show-toplevel)" && pnpm test; ls\necho 'a; b'`,
    ),
  ).toEqual([
    { words: ["cd", '"$(git rev-parse --show-toplevel)"'], redirects: [] },
    { words: ["pnpm", "test"], redirects: [] },
    { words: ["ls"], redirects: [] },
    { words: ["echo", "'a; b'"], redirects: [] },
  ]);
});

test("sets redirections and their targets apart, file descriptors too", () => {
  expect(shellCommands("cd</dev/null .. 2>&1 >out &>>log")).toEqual([
    { words: ["cd", ".."], redirects: ["/dev/null", "1", "out", "log"] },
  ]);
  expect(shellCommands("diff <(ls a) b")).toEqual([
    { words: ["diff", "<(ls a)", "b"], redirects: [] },
  ]);
});

test("keeps substitutions whole, nested quotes included", () => {
  expect(shellCommands(`cd "$(echo "a b")" \`pwd\` \${X:-a b}`)).toEqual([
    { words: ["cd", `"$(echo "a b")"`, "`pwd`", "${X:-a b}"], redirects: [] },
  ]);
});

test("skips comments at a word's start only", () => {
  expect(shellCommands("cd #x\n.. ; echo a#b")).toEqual([
    { words: ["cd"], redirects: [] },
    { words: [".."], redirects: [] },
    { words: ["echo", "a#b"], redirects: [] },
  ]);
});

test("unquotes as the shell passes a word", () => {
  for (const word of ["c\\d", "c''d", '"c"d', "$'cd'", "\\cd"])
    expect(unquote(word), word).toBe("cd");
});

test("tells words the shell expands", () => {
  for (const word of ["$X", '"$X"', "`pwd`", "a*", "{a,b}", "~bob", "$(x)"])
    expect(expands(word), word).toBe(true);
  for (const word of ["'$X'", "a\\*", '"a*"', "~/x", "plain", "$'x'"])
    expect(expands(word), word).toBe(false);
});
