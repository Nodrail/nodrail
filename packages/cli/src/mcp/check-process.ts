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
import { constants } from "node:os";
import { win32 } from "node:path";
import { redact } from "@nodrail/sdk/actions";
import { commandToRun, spawn } from "../spawn.js";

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
  /** The platform whose program lookup applies; this one's by default. */
  platform?: NodeJS.Platform;
}): Promise<ProcessRun> {
  const [command, ...args] = input.argv;
  const stdout = tail(OUTPUT_TAIL_BYTES);
  const stderr = tail(OUTPUT_TAIL_BYTES);
  // On Windows a bare name runs only from an absolute PATH folder. One that
  // isn't there doesn't start, as on POSIX: handed on, cross-spawn's lookup
  // and cmd.exe would both try the working folder, the check's copy, first.
  const program = commandToRun(command!, input.env, {
    platform: input.platform,
  });
  if (program === null)
    return Promise.resolve({
      code: 127,
      timedOut: false,
      output: {
        stdout: "",
        stderr: `${command} isn't in a folder on the check's PATH.`,
      },
    });
  return new Promise((resolve) => {
    let timedOut = false;
    let code: number | null = null;
    let settled = false;
    const child = spawn(program, args, {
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
