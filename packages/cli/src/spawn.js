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

// A variable as Node reads it on Windows: names match in any case, and when
// several do, the one whose name sorts first wins (`PATH` before `Path`).
const variable = (env, name) => {
  const [key] = Object.keys(env)
    .filter((each) => each.toUpperCase() === name)
    .sort();
  return key === undefined ? undefined : env[key];
};

/**
 * Where a bare command name is on Windows: the first file it names in an
 * absolute folder of the child's PATH, with an extension of its PATHEXT
 * (`.COM;.EXE;.BAT;.CMD` without one), or null. Never the working folder,
 * never a relative PATH entry, so a `npm.cmd` in the folder a command runs
 * in (a project, a check's copy) is never found. Windows names match in any
 * case, so each extension is tried once, as PATHEXT spells it.
 */
export function findOnWindowsPath(name, env, options = {}) {
  const { join = win32.join, exists = isFile } = options;
  const extensions = (variable(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((extension) => extension.trim())
    .filter(
      (extension) =>
        extension.startsWith(".") &&
        extension !== "." &&
        !/[\\/]/.test(extension),
    );
  const names = [
    ...(extensions.some((extension) =>
      name.toLowerCase().endsWith(extension.toLowerCase()),
    )
      ? [name]
      : []),
    ...extensions.map((extension) => `${name}${extension}`),
  ];
  for (const folder of (variable(env, "PATH") ?? "").split(";")) {
    const at = folder.trim().replace(/^"(.*)"$/, "$1");
    if (!at || !win32.isAbsolute(at)) continue;
    for (const each of names) {
      const path = join(at, each);
      if (exists(path)) return path;
    }
  }
  return null;
}

/**
 * The program to start for a command: on Windows a bare name found on the
 * child's PATH, as an absolute path (`findOnWindowsPath`), or null when it
 * isn't there; on POSIX, and for a name with a folder in it, the command as
 * given.
 *
 * A batch shim (`npm.cmd`, `pnpm.cmd`, `npx.cmd`) started by its bare name
 * runs in cmd.exe with `%~dp0` read as the working folder, not the shim's
 * own, so it can't find what it starts; cross-spawn finds the file but
 * hands cmd.exe the bare name. Started by its absolute path it works.
 */
export function commandToRun(command, env, options = {}) {
  const { platform = process.platform } = options;
  if (platform !== "win32" || /[\\/:]/.test(command)) return command;
  return findOnWindowsPath(command, env, options);
}

/**
 * What every spawn starts: `commandToRun`, or a bare name it doesn't find
 * as it is, for cmd.exe's built-ins (`echo`). cross-spawn and cmd.exe then
 * search for that name themselves, the working folder first. A check, its
 * setup and `evidence run` call `commandToRun` first and don't start one.
 */
export function resolveCommand(command, env, options = {}) {
  return commandToRun(command, env, options) ?? command;
}

/** The command resolved for the child's environment, as cross-spawn reads its arguments. */
export function spawnCommand(command, args, options, how = {}) {
  const given = args && !Array.isArray(args) ? args : options;
  return resolveCommand(command, given?.env ?? process.env, how);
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
  command = spawnCommand(command, args, options);
  const batch = batchWithoutComSpec(command, args, options);
  return batch
    ? nativeSpawn(...batch)
    : crossSpawn.spawn(command, args, options);
}

export function spawnSync(command, args, options) {
  command = spawnCommand(command, args, options);
  const batch = batchWithoutComSpec(command, args, options);
  return batch
    ? nativeSpawnSync(...batch)
    : crossSpawn.sync(command, args, options);
}
