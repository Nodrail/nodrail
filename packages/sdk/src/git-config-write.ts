// `git config` that writes the person's own config, not the repository's:
// what a filter driver there says, git runs in every repository.
import { basename } from "node:path";
import { programWords } from "./commands.ts";

/** Git's options before its command that take the next word as their value. */
const GIT_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);

/**
 * `git config` writing outside the repository's own config, as a command
 * line has it, or null: `--global`, `--system`, `--file`/`-f` or
 * `--edit`/`-e`, after any `-C dir` or `-c` chain, behind any prefix
 * (`env`, `sudo`, assignments), and inside a quoted line a shell runs.
 */
export function gitConfigWrite(command: string, depth = 0): string | null {
  for (const words of programWords(command))
    for (let at = 0; at < words.length; at += 1) {
      const word = words[at]!;
      if (/\s/.test(word) && depth < 2) {
        const inner = gitConfigWrite(word, depth + 1);
        if (inner) return inner;
      }
      if (!/^git(?:\.exe)?$/i.test(basename(word))) continue;
      let next = at + 1;
      while (words[next]?.startsWith("-"))
        next += GIT_VALUE_OPTIONS.has(words[next]!) ? 2 : 1;
      if (words[next] !== "config") continue;
      const scope = words
        .slice(next + 1)
        .find((arg) =>
          /^(?:--global|--system|--edit|--file(?:=.*)?|-[ef].*)$/.test(arg),
        );
      if (scope) return `git config ${scope}`;
    }
  return null;
}
