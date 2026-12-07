// Starting a host headless for a job, on this machine: the host's own
// command line, the brief on stdin (never in its arguments, so no shell or
// cmd.exe ever reads it, and no length limit cuts it), its output streamed
// through, and the whole process tree ended at the timeout, on an
// interrupt, and when the host exits.
import type { ChildProcess } from "node:child_process";
import type { Env } from "../config.ts";
import { commandToRun, spawn, spawnSync } from "../spawn.js";

export type JobHost = "claude-code" | "codex";

/**
 * The headless command line each host documents, with the prompt read
 * from stdin: `claude -p` reads it when no prompt is given, `codex exec -`
 * when the prompt is `-`. The session starts as the host was set up.
 */
export function hostCommand(host: JobHost) {
  return host === "claude-code"
    ? { command: "claude", args: ["-p"] }
    : { command: "codex", args: ["exec", "-"] };
}

/** How one attempt ended. */
export type Attempt = {
  /** The host's exit code, or null when a signal ended it or it never ran. */
  exitCode: number | null;
  timedOut: boolean;
  /** The runner was interrupted (SIGINT, SIGTERM, SIGHUP) and ended it. */
  interrupted: boolean;
  /** Why it couldn't be started, when it couldn't. */
  error?: string;
};

export type Launch = {
  command: string;
  args: string[];
  cwd: string;
  env: Env;
  stdin: string;
  timeoutMs: number;
  out: (text: string) => void;
  err: (text: string) => void;
  /** How long the tree has to end on SIGTERM before SIGKILL. */
  graceMs?: number;
  platform?: NodeJS.Platform;
};

const GRACE_MS = 10_000;
/** How long output still in flight is waited for once the host has exited. */
const DRAIN_MS = 2_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Ends a process and everything it started. On POSIX the host leads its own
 * process group, so the group is signalled; on Windows `taskkill /T` ends
 * the tree.
 */
export function endTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
  platform: NodeJS.Platform = process.platform,
) {
  const pid = child.pid;
  if (pid === undefined) return;
  if (platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is gone already.
  }
}

/** Starts the host and resolves once it has ended, within the timeout. */
export function launch(input: Launch): Promise<Attempt> {
  const platform = input.platform ?? process.platform;
  const program = commandToRun(input.command, input.env, { platform });
  if (program === null)
    return Promise.resolve({
      exitCode: null,
      timedOut: false,
      interrupted: false,
      error: `${input.command} isn't on PATH`,
    });
  return new Promise((resolve) => {
    let timedOut = false;
    let interrupted = false;
    let settled = false;
    const child = spawn(program, input.args, {
      cwd: input.cwd,
      env: input.env,
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group on POSIX, so the whole tree can be ended.
      detached: platform !== "win32",
      windowsHide: true,
    });
    let killer: NodeJS.Timeout | undefined;
    const end = () => {
      endTree(child, "SIGTERM", platform);
      killer ??= setTimeout(
        () => endTree(child, "SIGKILL", platform),
        input.graceMs ?? GRACE_MS,
      );
    };
    const timer = setTimeout(() => {
      timedOut = true;
      end();
    }, input.timeoutMs);
    const onSignal = () => {
      interrupted = true;
      end();
    };
    for (const signal of SIGNALS) process.on(signal, onSignal);
    const finish = (attempt: Attempt) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killer);
      for (const signal of SIGNALS) process.off(signal, onSignal);
      resolve(attempt);
    };
    child.stdout!.setEncoding("utf8").on("data", input.out);
    child.stderr!.setEncoding("utf8").on("data", input.err);
    // A host that exits before reading its brief closes the pipe: not ours to report.
    child.stdin!.on("error", () => {});
    child.stdin!.end(input.stdin);
    child.on("error", (error) =>
      finish({
        exitCode: null,
        timedOut,
        interrupted,
        error: error.message,
      }),
    );
    child.on("exit", (code) => {
      // What it left running ends with it (POSIX; on Windows the tree is
      // gone with its root unless it was ended above).
      if (platform !== "win32") endTree(child, "SIGKILL", platform);
      const result = { exitCode: code, timedOut, interrupted };
      const drained = setTimeout(() => {
        child.stdout!.destroy();
        child.stderr!.destroy();
        finish(result);
      }, DRAIN_MS);
      child.on("close", () => {
        clearTimeout(drained);
        finish(result);
      });
    });
  });
}
