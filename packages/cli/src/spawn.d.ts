// cross-spawn uses Node's spawn options and overloads.
export const spawn: typeof import("node:child_process").spawn;
export const spawnSync: typeof import("node:child_process").spawnSync;
/** A bare command name as an absolute path on Windows, else as given. */
export function resolveCommand(
  command: string,
  env: Record<string, string | undefined>,
  options?: {
    platform?: NodeJS.Platform;
    join?: (folder: string, name: string) => string;
    exists?: (path: string) => boolean;
  },
): string;
