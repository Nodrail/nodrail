// The command a refused chain should have been: when a shell call names a
// job's listed file through a chain, the refusal can name the lone call the
// lift takes instead.
import { relative, resolve, sep } from "node:path";
import { classifyCommand, plainWords } from "./commands.ts";
import {
  liftedCommand,
  touchedSetup,
  type SetupGuard,
  type SetupLift,
} from "./rules-guard.ts";
import { shellPath } from "./shell-path.ts";

/** The lone call to suggest, and the listed file it names. */
export type LoneLift = { command: string; file: string };

/**
 * When a chain was refused only for how it was run: one of its parts is a
 * command the lift takes on its own, and no other part names the setup,
 * a lone `cd` aside. Returns that command as it would be run alone, from
 * `cwd`, and the file it names, so the refusal can say so; null for
 * anything else, and when that command run alone would be refused too (a
 * `cd` out of the session's folder makes it `../…`).
 */
export function loneLiftedCommand(
  command: string,
  cwd: string,
  guard: SetupGuard,
  lift: SetupLift | null,
): LoneLift | null {
  if (!lift) return null;
  const { parts } = classifyCommand(command);
  if (!parts) return null;
  let at = cwd;
  let lone: LoneLift | null = null;
  for (const part of parts) {
    const words = plainWords(part);
    if (words?.[0] === "cd" && words.length === 2) {
      const folder = shellPath(words[1]!, at);
      if (folder === null) return null;
      at = folder;
      continue;
    }
    if (words && liftedCommand(part, at, lift)) {
      // Written as the agent's shell reads it: Git Bash takes `/` on
      // Windows, and a `\` there would be an escape.
      const path = relative(cwd, resolve(at, words.at(-1)!))
        .split(sep)
        .join("/");
      const file = /^[\w./-]+$/.test(path) ? path : `'${path}'`;
      lone ??= { command: [...words.slice(0, -1), file].join(" "), file };
      continue;
    }
    if (touchedSetup(part, at, guard) !== null) return null;
  }
  return lone && liftedCommand(lone.command, cwd, lift) ? lone : null;
}
