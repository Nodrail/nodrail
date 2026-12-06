import {
  spawn as nativeSpawn,
  spawnSync as nativeSpawnSync,
} from "node:child_process";
import { statSync } from "node:fs";
import { win32 } from "node:path";
import crossSpawn from "cross-spawn";

const isFile = (path) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

// A variable by any case of its name, as Windows reads it.
const variable = (env, name) =>
  Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];

/**
 * The program a bare command name runs, as an absolute path, found on the
 * child's PATH with its PATHEXT; on POSIX, and for a name with a folder in
 * it, the name as given, and so is a name that isn't found.
 *
 * On Windows a batch shim (`npm.cmd`, `pnpm.cmd`, `npx.cmd`) started by its
 * bare name runs in cmd.exe with `%~dp0` read as the working folder, not the
 * shim's own, so it can't find what it starts; cross-spawn finds the file
 * but hands cmd.exe the bare name. Started by its absolute path it works.
 * Only absolute PATH folders are searched, never the working folder or a
 * relative entry, so a `npm.cmd` in the folder a command runs in (a
 * project, a check's copy) is never the npm it runs.
 */
export function resolveCommand(command, env, options = {}) {
  const {
    platform = process.platform,
    join = win32.join,
    exists = isFile,
  } = options;
  if (platform !== "win32" || /[\\/:]/.test(command)) return command;
  const extensions = (variable(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter((extension) => extension.startsWith("."));
  const hasExtension = extensions.some((extension) =>
    command.toUpperCase().endsWith(extension.toUpperCase()),
  );
  const names = [
    ...(hasExtension ? [command] : []),
    ...extensions.flatMap((extension) => [
      `${command}${extension.toLowerCase()}`,
      `${command}${extension.toUpperCase()}`,
    ]),
  ];
  for (const folder of (variable(env, "PATH") ?? "").split(";")) {
    const at = folder.trim().replace(/^"(.*)"$/, "$1");
    if (!at || !win32.isAbsolute(at)) continue;
    for (const name of names) {
      const path = join(at, name);
      if (exists(path)) return path;
    }
  }
  return command;
}

/** The command resolved for the environment the child gets. */
function resolved(command, args, options) {
  const given = Array.isArray(args) ? options : args;
  return resolveCommand(command, given?.env ?? process.env);
}

function batchWithoutComSpec(command, args, options) {
  if (process.platform !== "win32" || process.env.ComSpec) return;
  const root = process.env.SystemRoot;
  if (!root || !win32.isAbsolute(root)) return;

  // Reuse cross-spawn's argv escaping. Its fallback cmd.exe would be looked
  // up on the child's PATH, which may intentionally omit system tools.
  const parsed = crossSpawn._parse(command, args, options);
  if (parsed.command !== "cmd.exe" || !parsed.options.windowsVerbatimArguments)
    return;
  const shell = win32.join(root, "System32", "cmd.exe");
  return [shell, parsed.args, { ...parsed.options, argv0: `"${shell}"` }];
}

// Run native executables with their argv intact and support Windows batch shims.
export function spawn(command, args, options) {
  command = resolved(command, args, options);
  const batch = batchWithoutComSpec(command, args, options);
  return batch
    ? nativeSpawn(...batch)
    : crossSpawn.spawn(command, args, options);
}

export function spawnSync(command, args, options) {
  command = resolved(command, args, options);
  const batch = batchWithoutComSpec(command, args, options);
  return batch
    ? nativeSpawnSync(...batch)
    : crossSpawn.sync(command, args, options);
}
