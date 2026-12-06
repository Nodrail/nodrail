// One process of a declared check (its setup or its command). On POSIX it
// starts its own process group, killed whole on timeout and once the
// command exits, so a descendant still in the group can't outlive it (one
// that starts its own session can). On Windows the tree is killed with
// taskkill only while the command is still running, on timeout or on
// shutdown: a process it left behind after exiting on its own isn't found,
// and an exited PID is never killed, since Windows may give it to another
// process. Its output is kept as a short tail for the
// person or agent diagnosing a failure, redacted, and never recorded.
import { spawnSync, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { constants } from "node:os";
import { win32 } from "node:path";
import { redact } from "@nodrail/sdk/actions";
import { spawn } from "../spawn.js";

/** How much of each stream's end is kept. */
export const OUTPUT_TAIL_BYTES = 4 * 1024;
/** How long the pipes may stay open after the process exits. */
const DRAIN_MS = 2000;

export type ProcessRun = {
  /** The exit code; 128 + the signal when a signal ended it, 127 when it couldn't start. */
  code: number;
  timedOut: boolean;
  /** The ends of stdout and stderr, redacted. Local only. */
  output: { stdout: string; stderr: string };
};

/** The last `max` bytes of a stream. */
function tail(max: number) {
  let kept = Buffer.alloc(0);
  let cut = false;
  return {
    add(chunk: Buffer) {
      kept = Buffer.concat([kept, chunk]);
      if (kept.length > max) {
        kept = kept.subarray(kept.length - max);
        cut = true;
      }
    },
    text() {
      // A cut can fall inside a character: drop the broken start.
      const text = kept.toString("utf8").replace(/^�+/, "");
      return redact(cut ? `… ${text}` : text);
    },
  };
}

/** The command that kills a process and its descendants on this platform. */
export function treeKill(
  pid: number,
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
): { command: string; args: string[] } | { group: number } {
  if (platform !== "win32") return { group: pid };
  // From the system folder, not the check's PATH, which may leave it out.
  const root = env.SystemRoot ?? env.SYSTEMROOT;
  const command =
    root && win32.isAbsolute(root)
      ? win32.join(root, "System32", "taskkill.exe")
      : "taskkill.exe";
  return { command, args: ["/PID", String(pid), "/T", "/F"] };
}

function killAll(child: ChildProcess, env: Record<string, string | undefined>) {
  if (child.pid === undefined) return;
  const how = treeKill(child.pid, process.platform, env);
  if ("group" in how) {
    try {
      process.kill(-how.group, "SIGKILL");
    } catch {
      // The group is gone already.
    }
    return;
  }
  spawnSync(how.command, how.args, { stdio: "ignore", windowsHide: true });
}

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** A variable of the check's environment, by any case of its name, as Windows reads it. */
const variable = (env: Record<string, string | undefined>, name: string) =>
  Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];

/**
 * The program a check's bare command name runs, as an absolute path, found
 * on the check's PATH with its PATHEXT; on POSIX, and for a name with a
 * folder in it, the name as given.
 *
 * On Windows a batch shim (`npm.cmd`, `pnpm.cmd`, `npx.cmd`) started by its
 * bare name runs in cmd.exe with `%~dp0` read as the working folder, not
 * the shim's own, so it can't find what it starts. Started by its absolute
 * path it can. The search reads only the PATH folders, never the working
 * folder, which is the project's copy: a `npm.cmd` committed there is never
 * the npm a check runs.
 */
export function resolveCommand(
  command: string,
  env: Record<string, string | undefined>,
  options: {
    platform?: NodeJS.Platform;
    join?: (folder: string, name: string) => string;
    exists?: (path: string) => boolean;
  } = {},
): string {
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
    // A relative folder would be read from the copy: never one of them.
    if (!at || !win32.isAbsolute(at)) continue;
    for (const name of names) {
      const path = join(at, name);
      if (exists(path)) return path;
    }
  }
  return command;
}

const signalCode = (signal: NodeJS.Signals | null) =>
  128 + ((signal && constants.signals[signal]) || 0);

/** Runs one argv in `cwd` with `env`, killing its whole tree after `timeoutMs`. */
export function runProcess(input: {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  /**
   * Given a way to kill the tree now, for a server that shuts down mid-run,
   * and the process's id (on POSIX, its group's).
   */
  started?: (kill: () => void, pid: number | undefined) => void;
}): Promise<ProcessRun> {
  const [command, ...args] = input.argv;
  const stdout = tail(OUTPUT_TAIL_BYTES);
  const stderr = tail(OUTPUT_TAIL_BYTES);
  return new Promise((resolve) => {
    let timedOut = false;
    let code: number | null = null;
    let settled = false;
    const child = spawn(resolveCommand(command!, input.env), args, {
      cwd: input.cwd,
      env: input.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      // Its own process group on POSIX, so the group can be killed whole.
      // On Windows a detached child gets its own console; taskkill /T
      // follows the tree instead.
      detached: process.platform !== "win32",
    });
    const finish = (final: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        code: final,
        timedOut,
        output: { stdout: stdout.text(), stderr: stderr.text() },
      });
    };
    let drain: NodeJS.Timeout | undefined;
    let exited = false;
    const kill = () => {
      if (!exited) killAll(child, input.env);
    };
    input.started?.(kill, child.pid);
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, input.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => stdout.add(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.add(chunk));
    child.once("error", () => finish(127));
    child.once("exit", (exit, signal) => {
      code = exit ?? signalCode(signal);
      exited = true;
      // What it left running in its group goes with it (POSIX only: the
      // group outlives its leader, a Windows PID doesn't).
      if (process.platform !== "win32") killAll(child, input.env);
      // A descendant outside the group could hold the pipes open.
      drain = setTimeout(() => finish(code!), DRAIN_MS);
    });
    child.once("close", () => finish(code ?? 128));
  });
}
