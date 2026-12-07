// Starting a host headless for a job, on this machine: the host's own
// command line, the brief on stdin (never in its arguments, so no shell or
// cmd.exe ever reads it, and no length limit cuts it), its output streamed
// through, and the whole process tree ended at the timeout, on an
// interrupt, and when the host exits. If nodrail itself is killed
// (SIGKILL), it can end nothing: the host may run on, its calls still
// judged by the hook, its session's lease held until it runs out.
import { spawnSync, type ChildProcess } from "node:child_process";
import type { Env } from "../config.ts";
import { treeKill } from "../mcp/check-process.ts";
import { commandToRun, spawn } from "../spawn.js";

export type JobHost = "claude-code" | "codex";

/**
 * The headless command line each host documents, with the prompt read
 * from stdin: `claude -p` reads it when no prompt is given, `codex exec -`
 * when the prompt is `-`. Nothing prompts a person, and Nodrail's hook is
 * the authority on every call:
 * - Claude Code runs in `dontAsk` mode, which refuses whatever isn't
 *   approved; the hook, which knows it is a job's session (NODRAIL_JOB),
 *   approves each call the policy allows. Never `bypassPermissions`.
 * - Codex runs in its `workspace-write` sandbox, approvals `never`: the
 *   hook denies what the policy doesn't allow, the sandbox keeps writes and
 *   commands to the repository (and temp folders), and what it refuses
 *   fails back to the agent instead of asking.
 * Flags on this launch only; no settings file is written.
 */
export function hostCommand(host: JobHost) {
  return host === "claude-code"
    ? { command: "claude", args: ["-p", "--permission-mode", "dontAsk"] }
    : {
        command: "codex",
        args: [
          "exec",
          "--sandbox",
          "workspace-write",
          "--config",
          'approval_policy="never"',
          "-",
        ],
      };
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

const GRACE_MS = 5_000;
/** How long output still in flight is waited for once the host has exited. */
const DRAIN_MS = 2_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Ends a process and everything it started. On POSIX the host leads its own
 * process group, so the group is signalled; on Windows `taskkill /T /F`,
 * from the system folder, ends the tree (`treeKill`, as checks are ended).
 */
export function endTree(
  child: Pick<ChildProcess, "pid">,
  signal: NodeJS.Signals,
  context: {
    platform: NodeJS.Platform;
    env: Env;
    run?: typeof spawnSync;
  },
) {
  const pid = child.pid;
  if (pid === undefined) return;
  const how = treeKill(pid, context.platform, context.env);
  if ("group" in how) {
    try {
      process.kill(-how.group, signal);
    } catch {
      // The group is gone already.
    }
    return;
  }
  (context.run ?? spawnSync)(how.command, how.args, {
    stdio: "ignore",
    windowsHide: true,
  });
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
    const tree = { platform, env: input.env };
    let killer: NodeJS.Timeout | undefined;
    const kill = () => endTree(child, "SIGKILL", tree);
    const end = () => {
      if (killer) return kill();
      endTree(child, "SIGTERM", tree);
      killer = setTimeout(kill, input.graceMs ?? GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      end();
    }, input.timeoutMs);
    // A second signal doesn't wait out the grace: the tree is killed.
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
    // A pipe that breaks (EPIPE) loses output, never the run.
    for (const stream of [child.stdout!, child.stderr!])
      stream.on("error", () => {});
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
      if (platform !== "win32") kill();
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
