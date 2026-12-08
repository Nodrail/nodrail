// Starting a host headless for a job, on this machine: the host's own
// command line, the brief on stdin (never in its arguments, so no shell or
// cmd.exe ever reads it, and no length limit cuts it), its output streamed
// through, and the whole process tree ended at the timeout, on an
// interrupt, and when the host exits. If nodrail itself is killed
// (SIGKILL), it can end nothing: the host may run on, its calls still
// judged by the hook, its session's lease held until it runs out.
import { spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
 *   fails back to the agent instead of asking. A `read-only` sandbox its
 *   config sets is kept: a job never loosens it.
 * Flags on this launch only; no settings file is written.
 */
export function hostCommand(
  host: JobHost,
  codex: { readOnly: boolean } = { readOnly: false },
) {
  return host === "claude-code"
    ? { command: "claude", args: ["-p", "--permission-mode", "dontAsk"] }
    : {
        command: "codex",
        args: [
          "exec",
          "--sandbox",
          codex.readOnly ? "read-only" : "workspace-write",
          "--config",
          'approval_policy="never"',
          "-",
        ],
      };
}

/** A top-level `sandbox_mode = "read-only"` in a Codex config file. */
const READ_ONLY = /^\s*sandbox_mode\s*=\s*["']read-only["']\s*(?:#.*)?$/m;

/**
 * Whether Codex's own config here sets a read-only sandbox: the person's
 * (`$CODEX_HOME/config.toml`, else `~/.codex/config.toml`) or the
 * project's (`.codex/config.toml`), read before any `[table]`. Profiles
 * aren't read.
 */
export function codexReadOnly(cwd: string, home: string, env: Env) {
  const files = [
    join(env.CODEX_HOME || join(home, ".codex"), "config.toml"),
    join(cwd, ".codex", "config.toml"),
  ];
  return files.some((file) => {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return false;
    }
    const top = text.split(/^\s*\[/m)[0] ?? "";
    return READ_ONLY.test(top);
  });
}

/** How one attempt ended. */
export type Attempt = {
  /** The host's exit code; null when a signal or nodrail ended it, or it never ran. */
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

/**
 * What a write says once the reader of nodrail's output has gone. Which one
 * depends on the platform and on timing, not on anything nodrail did: on
 * POSIX Node's stdio pipes are socket pairs, so a closed reader is EPIPE,
 * or ENOTCONN (macOS, once the socket is shut down) or ECONNRESET; on
 * Windows a pipe with no reader is EPIPE, or EOF once it is broken. After
 * the first of these Node destroys the stream, so later writes say
 * ERR_STREAM_DESTROYED or ERR_STREAM_WRITE_AFTER_END.
 */
const READER_GONE = new Set([
  "EPIPE",
  "ENOTCONN",
  "ECONNRESET",
  "EOF",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END",
]);

/**
 * Drops what `pipe` can't write because its reader has gone, for the rest
 * of the command; any other error is thrown as it would be unhandled.
 */
export function quietPipe(pipe: NodeJS.EventEmitter) {
  pipe.on("error", (error: NodeJS.ErrnoException) => {
    if (!READER_GONE.has(error.code ?? "")) throw error;
  });
}

let pipesQuiet = false;

/**
 * Once a job's host is started, a reader of nodrail's own output that goes
 * away (`nodrail job run … | head`) must not end nodrail: the host would be
 * left without its timeout, and its attempt unrecorded.
 */
function quietOwnPipes() {
  if (pipesQuiet) return;
  pipesQuiet = true;
  for (const pipe of [process.stdout, process.stderr]) quietPipe(pipe);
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
    // Whether nodrail ended the host: on Windows `taskkill /F` ends it with
    // exit code 1, which is taskkill's, not the host's.
    let ended = false;
    const kill = () => endTree(child, "SIGKILL", tree);
    const end = () => {
      ended = true;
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
    quietOwnPipes();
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
      // Ended by nodrail on Windows, it had no exit code of its own: as on
      // POSIX, where a signal leaves it null.
      const exitCode = ended && platform === "win32" ? null : code;
      const result = { exitCode, timedOut, interrupted };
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
