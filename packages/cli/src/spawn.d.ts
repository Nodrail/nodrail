// cross-spawn uses Node's spawn options and overloads.
export const spawn: typeof import("node:child_process").spawn;
export const spawnSync: typeof import("node:child_process").spawnSync;
type Lookup = {
  platform?: NodeJS.Platform;
  join?: (folder: string, name: string) => string;
  exists?: (path: string) => boolean;
};
type Env = Record<string, string | undefined>;
/** A bare name on an absolute folder of a Windows PATH, with PATHEXT, or null. */
export function findOnWindowsPath(
  name: string,
  env: Env,
  options?: Lookup,
): string | null;
/** The program to start: on Windows a bare name found on PATH, or null; else as given. */
export function commandToRun(
  command: string,
  env: Env,
  options?: Lookup,
): string | null;
/** `commandToRun`, keeping a bare name it doesn't find. */
export function resolveCommand(
  command: string,
  env: Env,
  options?: Lookup,
): string;
/** The command spawn starts, for its arguments as cross-spawn reads them. */
export function spawnCommand(
  command: string,
  args: unknown,
  options: unknown,
  how?: Lookup,
): string;
