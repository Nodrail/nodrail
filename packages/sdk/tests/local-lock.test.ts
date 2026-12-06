import * as fs from "node:fs";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  acquireLocalLock,
  LocalLockBusy,
  PROCESS_LOCK_STALE_MS,
  processAlive,
  withProcessLock,
} from "../src/local-lock.ts";
import {
  holderLives,
  LockTakenOver,
  MARKER,
  markerName,
  ownStart,
  startOf,
} from "../src/lock-holder.ts";

let io: {
  fs: typeof fs;
  kill: typeof process.kill;
  startOf?: (pid: number) => number | null;
  platform?: NodeJS.Platform;
  pause?: (ms: number) => void;
  warn?: (message: string) => void;
};

let folder: string;
beforeEach(() => {
  io = { fs: { ...fs }, kill: process.kill.bind(process) };
  folder = mkdtempSync(join(tmpdir(), "nodrail-lease-"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(folder, { force: true, recursive: true });
});

test("heartbeat renews a long-lived lease and releasing it stops renewal", () => {
  vi.useFakeTimers();
  const directory = join(folder, "lock");
  // Use the simulated wall clock for every filesystem heartbeat timestamp.
  const lock = acquireLocalLock(directory, { io });
  const [marker] = readdirSync(directory);
  const initial = new Date();
  utimesSync(join(directory, marker!), initial, initial);
  vi.advanceTimersByTime(35_000);
  expect(() => acquireLocalLock(directory, { io })).toThrow("Another nodrail");
  expect(lock.commit(() => "saved")).toBe("saved");
  lock.release();
  lock.release();
  expect(vi.getTimerCount()).toBe(0);
});

test("an expired lease cannot commit and another live commit guard postpones reclaim", () => {
  const directory = join(folder, "lock");
  const first = acquireLocalLock(directory, { io });
  const [marker] = readdirSync(directory);
  const age = () => utimesSync(join(directory, marker!), 1, 1);
  age();
  try {
    expect(() => first.commit(() => "stale")).toThrow(
      "local write lock expired",
    );
    withProcessLock(`${directory}.commit`, () => {
      expect(() => acquireLocalLock(directory, { io })).toThrow(
        "Another nodrail",
      );
    });
    const second = acquireLocalLock(directory, { io });
    try {
      expect(() => first.renew()).toThrow("local write lock expired");
      expect(second.commit(() => "current")).toBe("current");
    } finally {
      second.release();
    }
  } finally {
    first.release();
  }
});

test("process-owned locks only reclaim dead owners and preserve malformed markers", () => {
  const directory = join(folder, "lock");
  mkdirSync(directory);
  const malformed = join(directory, "unrecognized");
  writeFileSync(malformed, "");
  expect(() => withProcessLock(directory, () => undefined)).toThrow(
    "Another nodrail",
  );
  rmSync(malformed);
  const pid = 42;
  writeFileSync(join(directory, `${pid}-deadbeef`), "");
  vi.spyOn(io, "kill").mockImplementation((target) => {
    expect(target).toBe(pid);
    throw Object.assign(new Error("terminated"), { code: "ESRCH" });
  });
  expect(withProcessLock(directory, () => "recovered", io)).toBe("recovered");
});

const errno = (code: string) => Object.assign(new Error(code), { code });

function expiredMarker(directory: string) {
  mkdirSync(directory);
  const marker = join(directory, `${process.pid}-deadbeef`);
  writeFileSync(marker, "");
  utimesSync(marker, 1, 1);
  return marker;
}

test("an expired heartbeat cannot bring ownership back to life", () => {
  vi.useFakeTimers();
  const directory = join(folder, "lock");
  const held = acquireLocalLock(directory, { io });
  const [marker] = readdirSync(directory);
  utimesSync(join(directory, marker!), 1, 1);
  vi.advanceTimersByTime(5_000);
  try {
    expect(() => held.renew()).toThrow("local write lock expired");
  } finally {
    held.release();
  }
});

test.each(["directory", "marker", "unlink"])(
  "reclaim survives a competing release during %s inspection",
  (when) => {
    const directory = join(folder, "lock");
    const marker = expiredMarker(directory);
    if (when === "directory")
      vi.spyOn(io.fs, "readdirSync").mockImplementationOnce(() => {
        rmSync(directory, { recursive: true });
        throw errno("ENOENT");
      });
    if (when === "marker")
      vi.spyOn(io.fs, "statSync").mockImplementationOnce(() => {
        rmSync(marker);
        return undefined as never;
      });
    if (when === "unlink")
      vi.spyOn(io.fs, "unlinkSync").mockImplementationOnce(() => {
        rmSync(marker);
        throw errno("ENOENT");
      });
    const held = acquireLocalLock(directory, { io });
    try {
      expect(held.commit(() => "acquired")).toBe("acquired");
    } finally {
      held.release();
    }
  },
);

test.each([true, false])(
  "reclaim leaves a replacement marker alone even if expired is %s",
  (expired) => {
    const directory = join(folder, "lock");
    const marker = expiredMarker(directory);
    const replacement = join(directory, `${process.pid}-beefdead`);
    const firstObservation = fs.statSync(marker);
    const stat = io.fs.statSync;
    let observed = false;
    vi.spyOn(io.fs, "statSync").mockImplementation(((
      path: fs.PathLike,
      options?: fs.StatSyncOptions,
    ) => {
      // The marker's first observation: replaced right after it.
      if (observed || path !== marker) return stat(path, options);
      observed = true;
      rmSync(marker);
      writeFileSync(replacement, "");
      if (expired) utimesSync(replacement, 1, 1);
      return firstObservation;
    }) as typeof fs.statSync);
    expect(() => acquireLocalLock(directory, { io })).toThrow(
      "Another nodrail",
    );
    expect(readdirSync(directory)).toEqual([`${process.pid}-beefdead`]);
  },
);

test("when another owner populates a released directory, cleanup preserves it", () => {
  const directory = join(folder, "lock");
  const lock = acquireLocalLock(directory, { io });
  vi.spyOn(io.fs, "rmdirSync").mockImplementationOnce(() => {
    writeFileSync(join(directory, "replacement"), "");
    throw errno("ENOTEMPTY");
  });
  lock.release();
  expect(readdirSync(directory)).toEqual(["replacement"]);
});

test("an unexpected claim error propagates and leaves no prepared directory", () => {
  const directory = join(folder, "lock");
  vi.spyOn(io.fs, "renameSync").mockImplementationOnce(() => {
    throw new Error("filesystem failure");
  });
  expect(() => acquireLocalLock(directory, { io })).toThrow(
    "filesystem failure",
  );
  expect(readdirSync(folder)).toEqual([]);
});

test.each(["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"])(
  "a claim blocked with %s checks the owner and can reclaim a stale lock",
  (code) => {
    const directory = join(folder, "lock");
    expiredMarker(directory);
    vi.spyOn(io.fs, "renameSync").mockImplementationOnce(() => {
      throw errno(code);
    });
    const lock = acquireLocalLock(directory, { io });
    try {
      expect(lock.commit(() => "saved")).toBe("saved");
    } finally {
      lock.release();
    }
  },
);

test("an inaccessible process still owns its lock", () => {
  const kill = vi.fn<typeof process.kill>(() => {
    throw errno("EPERM");
  });
  expect(processAlive(42, kill)).toBe(true);
  expect(kill).toHaveBeenCalledWith(42, 0);
});

describe("on Windows, a lock path another process is deleting", () => {
  type Method =
    | "readdirSync"
    | "statSync"
    | "unlinkSync"
    | "rmdirSync"
    | "renameSync"
    | "utimesSync";
  let pause: ReturnType<typeof vi.fn<(ms: number) => void>>;
  let warn: ReturnType<typeof vi.fn<(message: string) => void>>;
  /** Milliseconds waited so far, as the lock asked to pause. */
  const waited = () => pause.mock.calls.reduce((sum, [ms]) => sum + ms, 0);

  beforeEach(() => {
    pause = vi.fn<(ms: number) => void>();
    warn = vi.fn<(message: string) => void>();
    io = {
      ...io,
      platform: "win32",
      pause,
      warn,
      // 42 owns nothing any more; every other process is alive.
      kill: (pid, signal) => {
        if (pid === 42) throw errno("ESRCH");
        return process.kill(pid, signal);
      },
    } as typeof io;
  });

  /** Fails `method` on paths matching `at` with `code`, `times` times. */
  function deleting(
    method: Method,
    at: (path: string) => boolean,
    code: string,
    times = Infinity,
  ) {
    const real = io.fs[method] as (...args: unknown[]) => unknown;
    let left = times;
    vi.spyOn(io.fs, method).mockImplementation(((...args: unknown[]) => {
      const path = String(args[method === "renameSync" ? 1 : 0]);
      if (at(path) && left > 0) {
        left--;
        throw errno(code);
      }
      return real(...args);
    }) as never);
  }

  const lockAt = () => join(folder, "lock");
  const guardAt = () => `${lockAt()}.commit`;
  const deadGuard = () => {
    mkdirSync(guardAt());
    writeFileSync(join(guardAt(), "42-deadbeef"), "");
  };
  const inLock = (path: string) => path.startsWith(lockAt() + sep);
  const inGuard = (path: string) => path.startsWith(guardAt() + sep);
  // Where acquiring an expired lock touches the lock, the guard and the entries.
  const sites: [string, Method, (path: string) => boolean, () => void][] = [
    ["lists the lock", "readdirSync", (path) => path === lockAt(), () => {}],
    ["reads a lock entry", "statSync", inLock, () => {}],
    ["deletes the expired entry", "unlinkSync", inLock, () => {}],
    [
      "removes the lock folder",
      "rmdirSync",
      (path) => path === lockAt(),
      () => {},
    ],
    ["claims the lock", "renameSync", (path) => path === lockAt(), () => {}],
    ["lists the guard", "readdirSync", (path) => path === guardAt(), deadGuard],
    ["reads a guard entry", "statSync", inGuard, deadGuard],
    ["deletes a guard entry", "unlinkSync", inGuard, deadGuard],
    [
      "removes the guard folder",
      "rmdirSync",
      (path) => path === guardAt(),
      deadGuard,
    ],
  ];
  const cases = sites.flatMap(([where, method, at, setup]) =>
    ["EPERM", "EACCES", "EBUSY"].map(
      (code) => [where, code, method, at, setup] as const,
    ),
  );

  test.each(cases)(
    "when it %s (%s), the claim waits, then takes the lock alone",
    (_where, code, method, at, setup) => {
      expiredMarker(lockAt());
      setup();
      deleting(method, at, code, 2);
      const lock = acquireLocalLock(lockAt(), { io });
      try {
        expect(readdirSync(lockAt())).toHaveLength(1);
        expect(readdirSync(lockAt())[0]).not.toBe(`${process.pid}-deadbeef`);
        expect(() => acquireLocalLock(lockAt(), { io })).toThrow(
          "Another nodrail",
        );
        expect(lock.commit(() => "saved")).toBe("saved");
      } finally {
        lock.release();
      }
      // Listing, reading or deleting decides nothing until it can: it waits.
      if (["readdirSync", "statSync", "unlinkSync"].includes(method))
        expect(pause).toHaveBeenCalled();
      // A folder that couldn't be removed is left empty, for the next claim.
      for (const name of readdirSync(folder))
        expect([name, readdirSync(join(folder, name))]).toEqual(["lock", []]);
    },
  );

  test.each(cases.filter(([, , method]) => method !== "rmdirSync"))(
    "when it %s (%s) for good, the claim reports busy and leaves no claim behind",
    (_where, code, method, at, setup) => {
      expiredMarker(lockAt());
      setup();
      deleting(method, at, code);
      expect(() => acquireLocalLock(lockAt(), { io })).toThrow(LocalLockBusy);
      // However many steps ran into it, the claim waited 1.5 s at most.
      expect(waited()).toBeLessThanOrEqual(1_500);
      // Nothing of this claim is left: no prepared folder, no entry of its own.
      expect(
        readdirSync(folder).filter((name) => name.includes(".claim-")),
      ).toEqual([]);
      if (fs.existsSync(lockAt()))
        expect(
          readdirSync(lockAt()).filter(
            (name) => name !== `${process.pid}-deadbeef`,
          ),
        ).toEqual([]);
    },
  );

  test("the lock, its guard and their release share one wait", () => {
    expiredMarker(lockAt());
    // The expired entry never goes, and the guard is slow to release.
    let guardFailures = 8;
    vi.spyOn(io.fs, "unlinkSync").mockImplementation((path) => {
      if (inLock(String(path))) throw errno("EPERM");
      if (inGuard(String(path)) && guardFailures-- > 0) throw errno("EPERM");
      return fs.unlinkSync(path);
    });
    expect(() => acquireLocalLock(lockAt(), { io })).toThrow(LocalLockBusy);
    expect(waited()).toBeLessThanOrEqual(1_500);
  });

  test("a live holder's entry stays held while it can't be read", () => {
    const held = acquireLocalLock(lockAt(), { io });
    try {
      const [marker] = readdirSync(lockAt());
      deleting("statSync", inLock, "EPERM");
      expect(() => acquireLocalLock(lockAt(), { io })).toThrow(LocalLockBusy);
      expect(readdirSync(lockAt())).toEqual([marker]);
    } finally {
      vi.restoreAllMocks();
      held.release();
    }
  });

  test.each(["EPERM", "EACCES", "EBUSY"])(
    "release and renewal wait out %s on the holder's own entry",
    (code) => {
      const lock = acquireLocalLock(lockAt(), { io });
      deleting("statSync", inLock, code, 2);
      deleting("utimesSync", inLock, code, 2);
      expect(lock.commit(() => "saved")).toBe("saved");
      deleting("unlinkSync", inLock, code, 2);
      lock.release();
      expect(readdirSync(folder)).toEqual([]);
    },
  );

  test("an entry deleted elsewhere for good ends the release, and expires renewal", () => {
    const lock = acquireLocalLock(lockAt(), { io });
    deleting("statSync", inLock, "EPERM");
    expect(() => lock.renew()).toThrow("local write lock expired");
    deleting("unlinkSync", inLock, "EPERM");
    expect(() => lock.release()).not.toThrow();
    // Its lease runs out and the next claim reclaims it: nothing to say.
    expect(warn).not.toHaveBeenCalled();
  });

  test("renewal outlasts a timestamp that can never be set, briefly on a heartbeat", () => {
    vi.useFakeTimers();
    const lock = acquireLocalLock(lockAt(), { io });
    try {
      deleting("utimesSync", inLock, "EPERM");
      expect(() => lock.renew()).not.toThrow();
      expect(waited()).toBeGreaterThan(0);
      expect(waited()).toBeLessThanOrEqual(1_500);
      expect(lock.commit(() => "saved")).toBe("saved");
      pause.mockClear();
      vi.advanceTimersByTime(5_000);
      // The heartbeat ran on the event loop: it waited 50 ms at most.
      expect(waited()).toBeGreaterThan(0);
      expect(waited()).toBeLessThanOrEqual(50);
    } finally {
      vi.restoreAllMocks();
      lock.release();
    }
  });

  test("a process lock that can never be released says others are blocked", () => {
    const directory = lockAt();
    deleting("unlinkSync", inLock, "EPERM");
    expect(withProcessLock(directory, () => "done", io)).toBe("done");
    expect(waited()).toBeLessThanOrEqual(1_500);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![0]).toContain("until this one exits");
    // Still held, as the warning says.
    vi.restoreAllMocks();
    expect(readdirSync(directory)).toHaveLength(1);
    expect(() => withProcessLock(directory, () => "again", io)).toThrow(
      "Another nodrail",
    );
  });

  test("elsewhere, EPERM on the lock is a real error", () => {
    expiredMarker(lockAt());
    io.platform = "linux";
    deleting("readdirSync", (path) => path === lockAt(), "EPERM");
    expect(() => acquireLocalLock(lockAt(), { io })).toThrow("EPERM");
    expect(pause).not.toHaveBeenCalled();
  });

  test("elsewhere, EBUSY on a claim is a real error", () => {
    io.platform = "linux";
    deleting("renameSync", (path) => path === lockAt(), "EBUSY");
    expect(() => acquireLocalLock(lockAt(), { io })).toThrow("EBUSY");
    expect(readdirSync(folder)).toEqual([]);
  });
});

describe("a holder's liveness", () => {
  const marker = (directory: string, name: string, ageMs: number) => {
    mkdirSync(directory, { recursive: true });
    const path = join(directory, name);
    writeFileSync(path, "");
    const at = new Date(Date.now() - ageMs);
    utimesSync(path, at, at);
    return path;
  };
  const uuid = "0123abcd-0123-4abc-8abc-0123456789ab";
  const signalled = () => vi.spyOn(io, "kill").mockImplementation(() => true);

  test("a short step's lock is taken back once past its cap, even from a live or unsignallable id", () => {
    const directory = join(folder, "step");
    for (const kill of [
      () => true,
      () => {
        throw errno("EPERM");
      },
    ]) {
      vi.spyOn(io, "kill").mockImplementation(kill as typeof process.kill);
      marker(directory, `42-${uuid}`, PROCESS_LOCK_STALE_MS - 5_000);
      expect(() => withProcessLock(directory, () => "never", io)).toThrow(
        LocalLockBusy,
      );
      rmSync(directory, { recursive: true });
      marker(directory, `42-${uuid}`, PROCESS_LOCK_STALE_MS + 1_000);
      expect(withProcessLock(directory, () => "taken", io)).toBe("taken");
    }
  });

  test("a long-held lock whose id another process reuses is taken back by its start time", () => {
    const directory = join(folder, "long");
    const started = Date.now() - 3_600_000;
    const name = `42-${started.toString(16)}-${uuid}`;
    signalled();
    // The same process, by its start time: still held, however long.
    io.startOf = () => started + 1_000;
    marker(directory, name, 600_000);
    expect(() => acquireLocalLock(directory, { leased: false, io })).toThrow(
      LocalLockBusy,
    );
    // Another process with that id: given up.
    io.startOf = () => started + 600_000;
    const lock = acquireLocalLock(directory, { leased: false, io });
    lock.release();
    // Young markers are judged by the id alone: no process is asked.
    io.startOf = vi.fn(() => null);
    marker(directory, name, 1_000);
    expect(() => acquireLocalLock(directory, { leased: false, io })).toThrow(
      LocalLockBusy,
    );
    expect(io.startOf).not.toHaveBeenCalled();
  });

  test("an unsignallable holder whose start can't be told holds an hour at most", () => {
    const directory = join(folder, "unknown");
    vi.spyOn(io, "kill").mockImplementation(() => {
      throw errno("EPERM");
    });
    io.startOf = () => null;
    marker(directory, `42-${uuid}`, 1_800_000);
    expect(() => acquireLocalLock(directory, { leased: false, io })).toThrow(
      LocalLockBusy,
    );
    rmSync(directory, { recursive: true });
    marker(directory, `42-${uuid}`, 3_700_000);
    acquireLocalLock(directory, { leased: false, io }).release();
  });

  test("an earlier nodrail's stale lock file is removed, and one that replaced it meanwhile is kept", () => {
    const file = join(folder, "legacy.lock");
    writeFileSync(file, "1");
    const old = new Date(Date.now() - 60_000);
    utimesSync(file, old, old);
    expect(withProcessLock(file, () => "taken", io)).toBe("taken");
    // Replaced between the look and the removal: the new one stays.
    writeFileSync(file, "1");
    utimesSync(file, old, old);
    const rename = io.fs.renameSync;
    let swapped = false;
    vi.spyOn(io.fs, "renameSync").mockImplementation((from, to) => {
      if (!swapped && from === file) {
        swapped = true;
        rmSync(file);
        writeFileSync(file, "fresh");
      }
      return rename(from, to);
    });
    expect(() => withProcessLock(file, () => "never", io)).toThrow(
      LocalLockBusy,
    );
    expect(fs.readFileSync(file, "utf8")).toBe("fresh");
    expect(
      readdirSync(folder).filter((name) => name.includes("stale")),
    ).toEqual([]);
  });
});

test("a holder that stalled past the cap and was taken over is fenced from writing", () => {
  const directory = join(folder, "fenced");
  const written: string[] = [];
  expect(() =>
    withProcessLock(
      directory,
      (lock) => {
        lock.fence();
        written.push("before");
        // Another nodrail found the marker past the cap and took the lock.
        for (const name of readdirSync(directory))
          rmSync(join(directory, name));
        writeFileSync(join(directory, `42-${"0".repeat(8)}`), "");
        lock.fence();
        written.push("after");
      },
      io,
    ),
  ).toThrow(LockTakenOver);
  expect(written).toEqual(["before"]);
  // The new holder's marker is left as it is.
  expect(readdirSync(directory)).toEqual([`42-${"0".repeat(8)}`]);
});

describe("on Windows", () => {
  /** Windows renames a folder over a file in its way; elsewhere that is ENOTDIR. */
  function windowsRename() {
    io.platform = "win32";
    const rename = fs.renameSync;
    io.fs.renameSync = (from, to) => {
      const target = fs.statSync(to, { throwIfNoEntry: false });
      if (fs.statSync(from).isDirectory() && target?.isFile()) rmSync(to);
      rename(from, to);
    };
  }

  test("an earlier nodrail's live lock file is never replaced by a lock folder", () => {
    windowsRename();
    const file = join(folder, "legacy.lock");
    writeFileSync(file, "held");
    expect(() => withProcessLock(file, () => "never", io)).toThrow(
      LocalLockBusy,
    );
    expect(fs.readFileSync(file, "utf8")).toBe("held");
    // Once stale it is taken, as anywhere.
    const old = new Date(Date.now() - 60_000);
    utimesSync(file, old, old);
    expect(withProcessLock(file, () => "taken", io)).toBe("taken");
  });

  test("a live holder is never dead for want of its start time", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      // No `ps` there: the start time can't be told, and nothing is run.
      expect(startOf(process.pid)).toBeNull();
      const owner = MARKER.exec(markerName(process.pid, ownStart()))!;
      const hour = 3_600_000;
      const alive = { kill: () => true as const, startOf };
      expect(holderLives(owner, 2 * hour, alive)).toBe(true);
      // Another user's process answers EPERM: it holds, up to an hour.
      const denied = {
        kill: () => {
          throw Object.assign(new Error("denied"), { code: "EPERM" });
        },
        startOf,
      };
      expect(holderLives(owner, hour / 2, denied)).toBe(true);
      expect(holderLives(owner, 2 * hour, denied)).toBe(false);
      // Only a process that is gone (ESRCH) holds nothing.
      const gone = {
        kill: () => {
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        },
        startOf,
      };
      expect(holderLives(owner, 0, gone)).toBe(false);
      // A live lock this process holds is busy to a second claim.
      const held = join(folder, "held");
      expect(() =>
        withProcessLock(held, () => withProcessLock(held, () => 1)),
      ).toThrow(LocalLockBusy);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });
});
