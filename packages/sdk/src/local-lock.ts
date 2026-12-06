import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";

const native = {
  fs,
  kill: process.kill.bind(process),
  platform: process.platform,
  pause: (ms: number) =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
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
};

const leaseMs = 30_000;
/** Waits for paths being deleted elsewhere: about a second in all. */
const settleWaits = [5, 10, 20, 40, 80, 120, 160, 200, 200, 200];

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

/** Runs `step` again while a deletion elsewhere is pending, then gives up. */
function retrying<T>(io: LockIO, step: () => T): T {
  for (const wait of settleWaits) {
    try {
      return settle(io, step);
    } catch (error) {
      if (!(error instanceof Pending)) throw error;
      (io.pause ?? native.pause)(wait);
    }
  }
  return settle(io, step);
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
    throw error;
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

function reclaim(folder: string, leased: boolean, io: LockIO) {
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
    return withProcessLock(`${folder}.commit`, clear, io);
  } catch (error) {
    if (error instanceof LocalLockBusy) return false;
    throw error;
  }
}

export class LocalLockBusy extends Error {}

export function withProcessLock<T>(
  folder: string,
  work: () => T,
  io: LockIO = native,
): T {
  const lock = acquireLocalLock(folder, { leased: false, io });
  try {
    return work();
  } finally {
    lock.release();
  }
}

/** Whether a failed claim found the lock taken, rather than failing outright. */
const taken = (error: unknown) =>
  ["EEXIST", "ENOTEMPTY", "EPERM", "EACCES", "EBUSY"].includes(
    errno(error) ?? "",
  );

/** Reclaims what's stale: "cleared", "held", or "pending" mid-deletion elsewhere. */
function tryReclaim(folder: string, leased: boolean, io: LockIO) {
  try {
    return reclaim(folder, leased, io) ? "cleared" : "held";
  } catch (error) {
    if (error instanceof Pending) return "pending";
    throw error;
  }
}

/** Moves the prepared folder into place, reclaiming what's stale; false when busy. */
function claim(prepared: string, folder: string, leased: boolean, io: LockIO) {
  let waits = 0;
  for (let attempt = 0; attempt < 4;) {
    try {
      io.fs.renameSync(prepared, folder);
      return true;
    } catch (error) {
      if (!taken(error)) throw error;
    }
    const outcome = tryReclaim(folder, leased, io);
    if (outcome === "held") return false;
    if (outcome === "cleared") attempt++;
    else {
      // Another contender is deleting part of the lock: look again once it
      // has finished, and report busy if it never does.
      const wait = settleWaits[waits++];
      if (wait === undefined) return false;
      (io.pause ?? native.pause)(wait);
    }
  }
  return false;
}

/** The holder's own marker: checked and touched, or let go. */
function holding(marker: string, leased: boolean, io: LockIO) {
  const expired = () =>
    new LocalLockBusy("The local write lock expired. Run the command again.");
  return {
    renew: () => {
      let state: fs.Stats | undefined;
      try {
        state = retrying(io, () =>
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
        retrying(io, () => io.fs.utimesSync(marker, now, now));
      } catch (error) {
        // Still fresh, as just checked: the next heartbeat renews it.
        if (!(error instanceof Pending)) throw error;
      }
    },
    /** Whether the marker is gone, so its folder may be removed. */
    remove: () => {
      try {
        retrying(io, () => io.fs.unlinkSync(marker));
        return true;
      } catch (error) {
        if (errno(error) === "ENOENT") return false;
        // Already being deleted, by a reclaimer of an expired lease, or held
        // open past every wait. Either way, the release has no more to do.
        if (error instanceof Pending) return false;
        throw error;
      }
    },
  };
}

/** Atomic instance publication and renewal by a marker whose name is never reused. */
export function acquireLocalLock(
  folder: string,
  { leased = true, io = native }: { leased?: boolean; io?: LockIO } = {},
) {
  io.fs.mkdirSync(dirname(folder), { recursive: true, mode: 0o700 });
  const prepared = io.fs.mkdtempSync(`${folder}.claim-`);
  const name = `${process.pid}-${randomUUID()}`;
  io.fs.writeFileSync(join(prepared, name), "", { flag: "wx", mode: 0o600 });
  let acquired = false;
  try {
    acquired = claim(prepared, folder, leased, io);
    if (!acquired)
      throw new LocalLockBusy(
        "Another nodrail is changing this project or machine. Try again when it has finished.",
      );
  } finally {
    if (!acquired)
      io.fs.rmSync(prepared, { recursive: true, force: true, maxRetries: 5 });
  }
  const { renew, remove } = holding(join(folder, name), leased, io);

  const heartbeat = leased
    ? setInterval(() => {
        try {
          renew();
        } catch {
          // The next operation will reject this expired instance.
        }
      }, 5_000).unref()
    : undefined;

  return {
    renew,
    commit<T>(write: () => T) {
      return withProcessLock(
        `${folder}.commit`,
        () => {
          renew();
          return write();
        },
        io,
      );
    },
    release() {
      clearInterval(heartbeat);
      if (remove()) removeEmpty(folder, io);
    },
  };
}
