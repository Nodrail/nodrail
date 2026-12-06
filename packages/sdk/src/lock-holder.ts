// Who holds a local lock: a marker named by its holder's process id and
// start time. A process lives while its id answers a signal, and is the
// same process while its start time matches the one recorded, so an id the
// system gave to another process since doesn't hold a lock.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type * as fs from "node:fs";
import type { Stats } from "node:fs";

/** When a process started, in ms, as `ps` tells it (POSIX); null when it can't. */
export function startOf(pid: number): number | null {
  if (process.platform === "win32") return null;
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    timeout: 2000,
  });
  const started =
    result.status === 0 ? Date.parse(result.stdout.trim()) : Number.NaN;
  return Number.isFinite(started) ? started : null;
}

/**
 * A lock held long (a project write, a telemetry sender) is checked against
 * its holder's start time once this old; younger, the id alone says, so a
 * busy hook never waits on `ps`.
 */
const startCheckMs = 60_000;
/** How far apart a recorded and a told start time may be: `ps` says seconds. */
const startSlackMs = 3_000;
/**
 * A holder whose process can't be signalled (EPERM: another user's) and
 * whose start can't be told holds no longer than this.
 */
const unverifiedMs = 3_600_000;

/** When this process started, recorded in its markers. */
export const ownStart = () => Math.round(performance.timeOrigin);

/** A marker's name: its holder's id and start time, and a name never reused. */
export const markerName = (pid: number, start: number) =>
  `${pid}-${start.toString(16)}-${randomUUID()}`;

/**
 * A marker's holder: `<pid>-<start, hex ms>-<uuid>`, or `<pid>-<hex>` as
 * earlier nodrails named it, with no start time.
 */
export const MARKER =
  /^([1-9][0-9]*)-(?:([0-9a-f]{1,13})-(?=[0-9a-f]{8}-[0-9a-f]{4}-))?[a-f0-9-]+$/;

/** Whether a marker's holder (MARKER's match) lives, its marker `age` ms old. */
export function holderLives(
  owner: RegExpExecArray,
  age: number,
  io: {
    kill: typeof process.kill;
    startOf?: (pid: number) => number | null;
  },
) {
  const pid = Number(owner[1]);
  let signalled = true;
  try {
    io.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    signalled = false;
  }
  if (age < startCheckMs) return true;
  const recorded = owner[2] === undefined ? null : parseInt(owner[2], 16);
  const started = recorded === null ? null : (io.startOf ?? startOf)(pid);
  if (recorded !== null && started !== null)
    return Math.abs(started - recorded) <= startSlackMs;
  return signalled || age < unverifiedMs;
}

/**
 * This process stalled holding a lock past its cap, and another took it
 * over: what it was about to write could replace newer work, so it
 * writes nothing. Never retried here; the call can be made again.
 */
export class LockTakenOver extends Error {}

/** A lock held while `work` runs: `fence` throws LockTakenOver once it is no longer this process's. */
export type HeldLock = { fence: () => void };

/** Throws LockTakenOver unless this process's marker is still in place. */
export function fenced(folder: string, marker: () => Stats | undefined) {
  let state: Stats | undefined;
  try {
    state = marker();
  } catch {
    state = undefined;
  }
  if (!state)
    throw new LockTakenOver(
      `Another nodrail took over ${folder} while this one was stalled, so nothing was written. Retry.`,
    );
}

/** An earlier nodrail's lock file, as observed: which one, and when touched. */
export const legacyOf = (state: Stats) =>
  `legacy:${state.ino}:${state.mtimeMs}` as const;

/** The filesystem and process calls a local lock makes. */
export type LockIO = {
  fs: Pick<
    typeof fs,
    | "mkdirSync"
    | "mkdtempSync"
    | "readdirSync"
    | "linkSync"
    | "renameSync"
    | "rmdirSync"
    | "rmSync"
    | "statSync"
    | "unlinkSync"
    | "utimesSync"
    | "writeFileSync"
  >;
  kill: typeof process.kill;
  /** When a process started, in ms; null when it can't be told. */
  startOf?: (pid: number) => number | null;
  platform?: NodeJS.Platform;
  pause?: (ms: number) => void;
  warn?: (message: string) => void;
};
