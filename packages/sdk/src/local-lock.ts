import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";

const native = {
  fs,
  kill: process.kill.bind(process),
  platform: process.platform,
  pause: (ms: number) =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  warn: (message: string) => process.emitWarning(message),
};
type LockIO = {
  fs: Pick<
    typeof fs,
    | "mkdirSync"
    | "mkdtempSync"
    | "readdirSync"
    | "renameSync"
    | "rmdirSync"
    | "rmSync"
    | "statSync"
    | "unlinkSync"
    | "utimesSync"
    | "writeFileSync"
  >;
  kill: typeof process.kill;
  platform?: NodeJS.Platform;
  pause?: (ms: number) => void;
  warn?: (message: string) => void;
};

const leaseMs = 30_000;
/**
 * A lock file an earlier nodrail left (one file, not a folder) is stale
 * once untouched this long, as those were.
 */
const legacyStaleMs = 30_000;
/**
 * The most an acquire, a commit or a release waits in all for paths being
 * deleted elsewhere, however many of its steps (the lock, its guard, their
 * entries) run into one. Each step's own filesystem calls come on top.
 */
const settleMs = 1_500;
/** A heartbeat blocks the event loop, so it waits far less. */
const heartbeatSettleMs = 50;

/** Time left to wait, shared by every step of one operation. */
type Budget = { left: number; next: number };
const budget = (ms: number): Budget => ({ left: ms, next: 5 });

/** Waits a little longer each time: false, without waiting, once spent. */
function wait(io: LockIO, time: Budget) {
  if (time.left <= 0) return false;
  const ms = Math.min(time.next, time.left);
  time.left -= ms;
  time.next = Math.min(time.next * 2, 200);
  (io.pause ?? native.pause)(ms);
  return true;
}

function errno(error: unknown) {
  return (error as NodeJS.ErrnoException).code;
}

/**
 * On Windows a file or folder that another process is deleting stays in
 * place until its last handle closes, and listing, reading or removing it
 * fails with EPERM, EACCES or EBUSY meanwhile. That is another contender's
 * step in progress, so look again shortly. Elsewhere these are real errors.
 */
function pending(error: unknown, io: LockIO) {
  return (
    (io.platform ?? process.platform) === "win32" &&
    ["EPERM", "EACCES", "EBUSY"].includes(errno(error) ?? "")
  );
}

/** A lock path was mid-deletion elsewhere: nothing was decided or removed. */
class Pending extends Error {}

function settle<T>(io: LockIO, step: () => T): T {
  try {
    return step();
  } catch (error) {
    if (pending(error, io)) throw new Pending("lock path is being deleted");
    throw error;
  }
}

/** Runs `step` again while a deletion elsewhere is pending, within `time`. */
function retrying<T>(io: LockIO, time: Budget, step: () => T): T {
  for (;;) {
    try {
      return settle(io, step);
    } catch (error) {
      if (!(error instanceof Pending) || !wait(io, time)) throw error;
    }
  }
}

export function processAlive(pid: number, kill = native.kill) {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return errno(error) !== "ESRCH";
  }
}

/** Removes the folder if empty. One left behind is cleared by the next claim. */
function removeEmpty(folder: string, io: LockIO) {
  try {
    io.fs.rmdirSync(folder);
  } catch (error) {
    if (
      !["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errno(error) ?? "") &&
      !pending(error, io)
    )
      throw error;
  }
}

/** Reclaim only the marker observed. A replacement always arrives nonempty. */
function observedStale(folder: string, leased: boolean, io: LockIO) {
  let names: string[];
  try {
    names = settle(io, () => io.fs.readdirSync(folder));
  } catch (error) {
    if (errno(error) === "ENOENT") return true;
    if (errno(error) !== "ENOTDIR") throw error;
    // An earlier nodrail's lock file: held while it is fresh.
    const state = settle(io, () =>
      io.fs.statSync(folder, { throwIfNoEntry: false }),
    );
    if (!state) return true;
    return Math.abs(Date.now() - state.mtimeMs) > legacyStaleMs
      ? folder
      : false;
  }
  if (names.length) {
    const [name] = names;
    const owner = /^([1-9][0-9]*)-[a-f0-9-]+$/.exec(name ?? "");
    if (names.length !== 1 || !owner) return false;
    const marker = join(folder, name!);
    const state = settle(io, () =>
      io.fs.statSync(marker, { throwIfNoEntry: false }),
    );
    if (!state) return true;
    if (
      processAlive(Number(owner[1]), io.kill) &&
      (!leased || Date.now() - state.mtimeMs < leaseMs)
    )
      return false;
    return marker;
  }
  return true;
}

function reclaim(folder: string, leased: boolean, io: LockIO, time: Budget) {
  const stale = observedStale(folder, leased, io);
  if (!stale) return false;
  // Recheck under the same guard used for committing a staged write. The
  // first observation keeps contenders off the guard while the lease is live.
  const clear = () => {
    const current = observedStale(folder, leased, io);
    if (!current || (typeof current === "string" && current !== stale))
      return false;
    if (typeof current === "string") {
      try {
        settle(io, () => io.fs.unlinkSync(current));
      } catch (error) {
        if (errno(error) !== "ENOENT") throw error;
      }
    }
    removeEmpty(folder, io);
    return true;
  };
  if (!leased) return clear();
  try {
    return guarded(`${folder}.commit`, clear, io, time);
  } catch (error) {
    if (error instanceof LocalLockBusy) return false;
    throw error;
  }
}

export class LocalLockBusy extends Error {}
/** The lock this process held is gone: never waited on, never retried. */
class Expired extends LocalLockBusy {}

/**
 * Runs `work` holding the process lock at `folder`: held while this
 * process lives, so one that dies holding it is taken back at once. With
 * `wait`, a lock another process holds is waited for that many
 * milliseconds; then `busy`, when given, says what was busy.
 */
export function withProcessLock<T>(
  folder: string,
  work: () => T,
  io: LockIO = native,
  { wait = 0, busy }: { wait?: number; busy?: string } = {},
): T {
  const until = Date.now() + wait;
  for (;;) {
    try {
      return guarded(folder, work, io, budget(settleMs));
    } catch (error) {
      if (!(error instanceof LocalLockBusy) || error instanceof Expired)
        throw error;
      if (Date.now() >= until)
        throw busy
          ? new LocalLockBusy(`${busy}: another nodrail holds ${folder}.`)
          : error;
      (io.pause ?? native.pause)(10 + Math.floor(Math.random() * 20));
    }
  }
}

/** Runs `work` under a process lock taken, and given back, within `time`. */
function guarded<T>(folder: string, work: () => T, io: LockIO, time: Budget) {
  const lock = acquire(folder, false, io, time);
  try {
    return work();
  } catch (error) {
    // Not the lock's own busy: `work` failed, and is never run again.
    if (error instanceof LocalLockBusy && !(error instanceof Expired))
      throw new Expired(error.message);
    throw error;
  } finally {
    lock.release();
  }
}

/** Whether a failed claim found the lock taken, rather than failing outright. */
const taken = (error: unknown, io: LockIO) =>
  ["EEXIST", "ENOTEMPTY", "ENOTDIR", "EPERM", "EACCES"].includes(
    errno(error) ?? "",
  ) ||
  (errno(error) === "EBUSY" && pending(error, io));

/** Reclaims what's stale: "cleared", "held", or "pending" mid-deletion elsewhere. */
function tryReclaim(folder: string, leased: boolean, io: LockIO, time: Budget) {
  try {
    return reclaim(folder, leased, io, time) ? "cleared" : "held";
  } catch (error) {
    if (error instanceof Pending) return "pending";
    throw error;
  }
}

/** Moves the prepared folder into place, reclaiming what's stale; false when busy. */
function claim(
  prepared: string,
  folder: string,
  { leased, io, time }: { leased: boolean; io: LockIO; time: Budget },
) {
  for (let attempt = 0; attempt < 4;) {
    try {
      io.fs.renameSync(prepared, folder);
      return true;
    } catch (error) {
      if (!taken(error, io)) throw error;
    }
    const outcome = tryReclaim(folder, leased, io, time);
    if (outcome === "held") return false;
    if (outcome === "cleared") attempt++;
    // Another contender is deleting part of the lock: look again once it
    // has finished, and report busy if it doesn't in time.
    else if (!wait(io, time)) return false;
  }
  return false;
}

/** The holder's own marker: checked and touched, or let go. */
function holding(marker: string, leased: boolean, io: LockIO) {
  const expired = () =>
    new Expired("The local write lock expired. Run the command again.");
  return {
    renew: (time: Budget) => {
      let state: fs.Stats | undefined;
      try {
        state = retrying(io, time, () =>
          io.fs.statSync(marker, { throwIfNoEntry: false }),
        );
      } catch (error) {
        if (error instanceof Pending) throw expired();
        throw error;
      }
      if (!state || (leased && Date.now() - state.mtimeMs >= leaseMs))
        throw expired();
      const now = new Date();
      try {
        retrying(io, time, () => io.fs.utimesSync(marker, now, now));
      } catch (error) {
        // Still fresh, as just checked: the next heartbeat renews it.
        if (!(error instanceof Pending)) throw error;
      }
    },
    /** Whether the marker is gone, so its folder may be removed. */
    remove: (time: Budget) => {
      try {
        retrying(io, time, () => io.fs.unlinkSync(marker));
        return true;
      } catch (error) {
        if (errno(error) === "ENOENT") return false;
        if (!(error instanceof Pending)) throw error;
        // A leased marker left behind expires with its lease, and the next
        // claim reclaims it. A process lock's marker counts as held for as
        // long as this process lives, so other nodrail processes are busy
        // until it exits: say so rather than leave them blocked unexplained.
        if (!leased)
          (io.warn ?? native.warn)(
            `nodrail could not release the lock at ${dirname(marker)}: Windows keeps its entry in use. Other nodrail processes will find it busy until this one exits.`,
          );
        return false;
      }
    },
  };
}

/** Atomic instance publication and renewal by a marker whose name is never reused. */
export function acquireLocalLock(
  folder: string,
  { leased = true, io = native }: { leased?: boolean; io?: LockIO } = {},
) {
  return acquire(folder, leased, io);
}

/**
 * Takes the lock. A process lock taken as one step of a larger operation
 * shares its `time`, for the claim and for the release.
 */
function acquire(folder: string, leased: boolean, io: LockIO, shared?: Budget) {
  io.fs.mkdirSync(dirname(folder), { recursive: true, mode: 0o700 });
  const prepared = io.fs.mkdtempSync(`${folder}.claim-`);
  const name = `${process.pid}-${randomUUID()}`;
  io.fs.writeFileSync(join(prepared, name), "", { flag: "wx", mode: 0o600 });
  let acquired = false;
  try {
    acquired = claim(prepared, folder, {
      leased,
      io,
      time: shared ?? budget(settleMs),
    });
    if (!acquired)
      throw new LocalLockBusy(
        "Another nodrail is changing this project or machine. Try again when it has finished.",
      );
  } finally {
    if (!acquired)
      io.fs.rmSync(prepared, { recursive: true, force: true, maxRetries: 5 });
  }
  const marker = holding(join(folder, name), leased, io);
  const renew = () => marker.renew(budget(settleMs));

  const heartbeat = leased
    ? setInterval(() => {
        try {
          marker.renew(budget(heartbeatSettleMs));
        } catch {
          // The next operation will reject this expired instance.
        }
      }, 5_000).unref()
    : undefined;

  return {
    renew,
    commit<T>(write: () => T) {
      const time = budget(settleMs);
      return guarded(
        `${folder}.commit`,
        () => {
          marker.renew(time);
          return write();
        },
        io,
        time,
      );
    },
    release() {
      clearInterval(heartbeat);
      if (marker.remove(shared ?? budget(settleMs))) removeEmpty(folder, io);
    },
    /**
     * Hands a process lock to another live process, such as one this one
     * started to carry on its work: it holds it from now, and gives it
     * back with `releaseHeldLock`.
     */
    handOver(pid: number) {
      clearInterval(heartbeat);
      io.fs.renameSync(
        join(folder, name),
        join(folder, `${pid}-${randomUUID()}`),
      );
    },
  };
}

/** Gives back what a lock handed to this process holds; nothing when it holds none. */
export function releaseHeldLock(folder: string, io: LockIO = native) {
  let names: string[];
  try {
    names = io.fs.readdirSync(folder);
  } catch {
    return;
  }
  const mine = names.filter((each) => each.startsWith(`${process.pid}-`));
  for (const each of mine) io.fs.rmSync(join(folder, each), { force: true });
  if (mine.length) removeEmpty(folder, io);
}
