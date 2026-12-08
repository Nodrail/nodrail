// The command a refused chain should have been: when a shell call names a
// job's listed file through a chain, the refusal can name the lone call the
// lift takes instead.
import { relative, resolve } from "node:path";
import { classifyCommand, plainWords } from "./commands.ts";
import {
  liftedCommand,
  touchedSetup,
  type SetupGuard,
  type SetupLift,
} from "./rules-guard.ts";

/**
 * When a chain was refused only for how it was run: one of its parts is a
 * command the lift takes on its own, and no other part names the setup,
 * a lone `cd` aside. Returns that command as it would be run alone, from
 * `cwd`, so the refusal can say so; null for anything else.
 */
export function loneLiftedCommand(
  command: string,
  cwd: string,
  guard: SetupGuard,
  lift: SetupLift | null,
): string | null {
  if (!lift) return null;
  const { parts } = classifyCommand(command);
  if (!parts) return null;
  let at = cwd;
  let lone: string | null = null;
  for (const part of parts) {
    const words = plainWords(part);
    if (words?.[0] === "cd" && words.length === 2) {
      at = resolve(at, words[1]!);
      continue;
    }
    if (words && liftedCommand(part, at, lift)) {
      const path = relative(cwd, resolve(at, words.at(-1)!));
      const shown = /^[\w./-]+$/.test(path) ? path : `'${path}'`;
      lone ??= [...words.slice(0, -1), shown].join(" ");
      continue;
    }
    if (touchedSetup(part, at, guard) !== null) return null;
  }
  return lone;
}
