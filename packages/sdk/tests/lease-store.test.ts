import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  ACTIVE_LEASE_SECONDS,
  DISPATCH_LEASE_SECONDS,
} from "../src/coordination-rules.ts";
import { LockTakenOver } from "../src/lock-holder.ts";
import {
  RENEW_SECONDS,
  admitLeases,
  releaseLeases,
  renewLeases,
  type LeaseLimit,
} from "../src/lease-store.ts";
import { legacyGroup } from "../src/lease-carry.ts";
import { listLeases } from "../src/lease-list.ts";
import { sessionRef } from "../src/session-ref.ts";

// The one local store a run limit counts in without a control plane: by
// (limit, value), held by a session or one of its dispatches, under one
// expiry and renewal policy.

// Hooks of their own, side by side.
const leases = fileURLToPath(new URL("../src/lease-store.ts", import.meta.url));
// Resolved here: the scratch folder has no node_modules of its own.
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const run = promisify(execFile);

function folder() {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-leases-")),
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 9, minutes));
const one: LeaseLimit = { id: "solo", max: 1, count: "sessions" };
const two: LeaseLimit = { id: "pair", max: 2, count: "sessions" };
const counted = ["solo", "pair", "per-run"];

const take = (
  root: string,
  session: string,
  fields: Partial<Parameters<typeof admitLeases>[1]> & { value?: string } = {},
) => {
  const { value = "ENG-1", ...rest } = fields;
  return admitLeases(root, {
    session,
    run: `acme/app/${session}`,
    now: at(0),
    claims: [{ limit: one, value }],
    counted,
    ...rest,
  }).full;
};

const holders = (full: ReturnType<typeof take>) =>
  full.map(({ limit, active, holder }) => [limit.id, active, holder.run]);

describe("session leases", () => {
  test("the first session holds the value; the next is refused, named the oldest", () => {
    const root = folder();
    expect(take(root, "a")).toEqual([]);
    expect(holders(take(root, "b", { now: at(2) }))).toEqual([
      ["solo", 1, "acme/app/a"],
    ]);
    // A refused session takes no place; the holder keeps its own.
    expect(take(root, "a", { now: at(5) })).toEqual([]);
    const { leases } = JSON.parse(
      readFileSync(join(root, "leases.json"), "utf8"),
    );
    expect(leases).toHaveLength(1);
    expect(leases[0]).toMatchObject({
      limit: "solo",
      session: sessionRef("a"),
      run: "acme/app/a",
      started_at: at(0).toISOString(),
      seen_at: at(5).toISOString(),
    });
    // Values and session ids are kept as digests; nothing half-written is left.
    expect(JSON.stringify(leases)).not.toContain("ENG-1");
    expect(readdirSync(root).sort()).toEqual(["leases.json"]);
  });

  test("a lease that ran out is taken over", () => {
    const root = folder();
    take(root, "a");
    expect(take(root, "b", { now: at(10) })).toEqual([]);
    expect(holders(take(root, "a", { now: at(11) }))).toEqual([
      ["solo", 1, "acme/app/b"],
    ]);
  });

  test("a clock that moved either way can't keep the value held", () => {
    const ahead = folder();
    take(ahead, "a", { now: new Date(at(0).getTime() + 86_400_000) });
    expect(take(ahead, "b")).toEqual([]);
    const back = folder();
    take(back, "a");
    expect(
      take(back, "b", { now: new Date(at(0).getTime() - 3_600_000) }),
    ).toEqual([]);
    const near = folder();
    take(near, "a", { now: at(8) });
    expect(take(near, "b", { now: at(1) })).toHaveLength(1);
  });

  test("each limit counts its own holders; one that warns lets the session in, counted", () => {
    const root = folder();
    const warn = { ...one, mode: "warn" as const };
    const both = (session: string) =>
      take(root, session, {
        claims: [
          { limit: warn, value: "ENG-1" },
          { limit: two, value: "ENG-1" },
        ],
      });
    both("a");
    expect(holders(both("b"))).toEqual([["solo", 1, "acme/app/a"]]);
    expect(holders(both("c"))).toEqual([
      ["solo", 2, "acme/app/a"],
      ["pair", 2, "acme/app/a"],
    ]);
    // c was refused by the pair: it holds nothing, even under the one that warns.
    expect(holders(both("b"))).toEqual([["solo", 1, "acme/app/a"]]);
    expect(both("a")).toEqual([]);
  });

  test("a session refused after a lower limit gives up its place", () => {
    const root = folder();
    take(root, "a", { claims: [{ limit: two, value: "ENG-1" }] });
    take(root, "b", { claims: [{ limit: two, value: "ENG-1" }] });
    const lowered = { ...two, max: 1 };
    expect(
      take(root, "b", { claims: [{ limit: lowered, value: "ENG-1" }] }),
    ).toHaveLength(1);
    expect(
      take(root, "c", { claims: [{ limit: two, value: "ENG-1" }] }),
    ).toEqual([]);
  });

  test("a session refused for a new value gives back its old one", () => {
    const root = folder();
    take(root, "a");
    take(root, "b", { value: "ENG-2" });
    // a moves to ENG-2, which b holds: refused, and ENG-1 is free at once.
    expect(take(root, "a", { value: "ENG-2" })).toHaveLength(1);
    expect(take(root, "c")).toEqual([]);
  });

  test("a session whose run has no value any more gives back its lease", () => {
    const root = folder();
    take(root, "a");
    take(root, "a", { claims: [] });
    expect(take(root, "b")).toEqual([]);
  });

  test("a stopped run's session has let go", () => {
    const root = folder();
    take(root, "a");
    expect(take(root, "b", { stopped: (run) => run === "acme/app/a" })).toEqual(
      [],
    );
  });

  test("counting runs counts a run's sessions once", () => {
    const root = folder();
    const perRun: LeaseLimit = { id: "per-run", max: 1, count: "runs" };
    const claims = [{ limit: perRun, value: "" }];
    expect(take(root, "a", { claims, run: "feat/x" })).toEqual([]);
    // Another session of the same run is in; another run isn't.
    expect(take(root, "a2", { claims, run: "feat/x" })).toEqual([]);
    expect(holders(take(root, "b", { claims, run: "feat/y" }))).toEqual([
      ["per-run", 1, "feat/x"],
    ]);
    // The run keeps its place while one of its sessions lives.
    releaseLeases(root, { session: "a" });
    expect(take(root, "b", { claims, run: "feat/y" })).toHaveLength(1);
    releaseLeases(root, { session: "a2" });
    expect(take(root, "b", { claims, run: "feat/y" })).toEqual([]);
  });

  test("ending a session gives back its leases, by its id or its short ref", () => {
    const root = folder();
    take(root, "a");
    take(root, "a", {
      claims: [
        { limit: one, value: "ENG-1" },
        { limit: two, value: "ENG-2" },
      ],
    });
    expect(releaseLeases(root, { session: "a" })).toBe(2);
    expect(take(root, "c")).toEqual([]);
    expect(releaseLeases(root, { session: sessionRef("c").slice(0, 12) })).toBe(
      1,
    );
    expect(readdirSync(root)).toEqual([]);
    expect(releaseLeases(folder(), { session: "a" })).toBe(0);
  });

  test("a store that can't be read is never taken for an empty one, and says which file to delete", () => {
    const root = folder();
    const file = join(root, "leases.json");
    writeFileSync(file, "{not json");
    expect(() => take(root, "a")).toThrow(
      `The run limit leases in ${file} can't be read`,
    );
    expect(() => take(root, "a")).toThrow("Delete that file to start afresh");
    writeFileSync(file, JSON.stringify({ leases: [{ limit: "solo" }] }));
    expect(() => take(root, "a")).toThrow(file);
  });

  test.each([
    ["its marker was taken", true],
    ["the store changed under it", false],
  ])(
    "a writer that stalled past the lock's cap writes nothing once %s",
    (_, markerTaken) => {
      const root = folder();
      const file = join(root, "leases.json");
      take(root, "a", { claims: [{ limit: two, value: "ENG-1" }] });
      const newer = JSON.stringify({
        leases: [],
        by: "the one that took over",
      });
      let stalled = false;
      // Runs inside the locked change: the stall, and another nodrail's
      // takeover and write meanwhile.
      const stopped = () => {
        const lock = `${file}.lock`;
        if (stalled || !existsSync(lock)) return false;
        stalled = true;
        if (markerTaken)
          for (const name of readdirSync(lock)) rmSync(join(lock, name));
        writeFileSync(file, newer);
        return false;
      };
      expect(() =>
        take(root, "b", {
          claims: [{ limit: two, value: "ENG-1" }],
          stopped,
        }),
      ).toThrow(LockTakenOver);
      expect(stalled).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(newer);
      // Retried, it counts against what the one that took over wrote.
      expect(
        take(root, "b", { claims: [{ limit: two, value: "ENG-1" }] }),
      ).toEqual([]);
    },
  );

  test("fields a later nodrail adds are read past", () => {
    const root = folder();
    take(root, "a");
    const file = join(root, "leases.json");
    const { leases } = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(
      file,
      JSON.stringify({ leases: [{ ...leases[0], later: 1 }], also: true }),
    );
    expect(holders(take(root, "b"))).toEqual([["solo", 1, "acme/app/a"]]);
  });

  test("a session whose run key changed keeps its place under a limit that counts runs", () => {
    const root = folder();
    const perRun: LeaseLimit = { id: "per-run", max: 1, count: "runs" };
    const claims = [{ limit: perRun, value: "" }];
    expect(take(root, "a", { claims, run: "feat/x" })).toEqual([]);
    // Its branch moved: still its own place, not one it waits behind.
    expect(take(root, "a", { claims, run: "feat/y", now: at(2) })).toEqual([]);
    expect(holders(take(root, "b", { claims, run: "feat/z" }))).toEqual([
      ["per-run", 1, "feat/y"],
    ]);
    // Two sessions of one run, one moving away: the other's run is ahead.
    const two: LeaseLimit = { id: "per-run", max: 2, count: "runs" };
    const both = [{ limit: two, value: "" }];
    const other = folder();
    take(other, "c", { claims: both, run: "feat/c" });
    take(other, "d", { claims: both, run: "feat/c", now: at(1) });
    expect(
      take(other, "d", { claims: both, run: "feat/d", now: at(2) }),
    ).toEqual([]);
  });
});

describe("dispatch leases", () => {
  const perCustomer: LeaseLimit = {
    id: "per-customer",
    max: 1,
    count: "dispatches",
  };
  const dispatch = (
    root: string,
    session: string,
    call: string,
    value = "acme",
    now = at(0),
  ) =>
    admitLeases(root, {
      session,
      run: `acme/app/${session}`,
      now,
      claims: [{ limit: perCustomer, value, call }],
      counted: [],
      attempt: `attempt-${call}`,
    });

  test("each dispatch holds a place until it ends; the same call is the same place", () => {
    const root = folder();
    expect(dispatch(root, "a", "call-1")).toEqual({ full: [], created: true });
    expect(dispatch(root, "a", "call-1")).toEqual({
      full: [],
      created: false,
    });
    // Another dispatch of the same session on the same value is refused.
    expect(dispatch(root, "a", "call-2").full).toHaveLength(1);
    expect(dispatch(root, "b", "call-3", "globex").full).toEqual([]);
    expect(releaseLeases(root, { session: "a", call: "call-1" })).toBe(1);
    expect(dispatch(root, "a", "call-2").full).toEqual([]);
  });

  test("a turn's end gives back its dispatches, and keeps its session's own lease", () => {
    const root = folder();
    take(root, "a");
    dispatch(root, "a", "call-1");
    expect(releaseLeases(root, { session: "a", dispatches: true })).toBe(1);
    expect(listLeases(root, at(1))).toMatchObject([
      { holds: "session", limit: "solo" },
    ]);
  });

  test("an admission rolled back gives back only what it took", () => {
    const root = folder();
    dispatch(root, "a", "call-1");
    dispatch(root, "b", "call-2", "globex");
    expect(releaseLeases(root, { attempt: "attempt-call-2" })).toBe(1);
    expect(listLeases(root, at(1))).toHaveLength(1);
  });

  test("a dispatch refused leaves its session's own lease alone", () => {
    const root = folder();
    dispatch(root, "a", "call-1");
    take(root, "b");
    expect(
      admitLeases(root, {
        session: "b",
        run: "acme/app/b",
        now: at(1),
        claims: [
          { limit: one, value: "ENG-1" },
          { limit: perCustomer, value: "acme", call: "call-2" },
        ],
        counted,
      }).full.map(({ limit }) => limit.id),
    ).toEqual(["per-customer"]);
    expect(take(root, "c", { now: at(1) })).toHaveLength(1);
  });

  test("a dispatch holds for DISPATCH_LEASE_SECONDS past its session's last sign of life, a session for ACTIVE_LEASE_SECONDS", () => {
    expect(DISPATCH_LEASE_SECONDS).toBe(3600);
    expect(ACTIVE_LEASE_SECONDS).toBe(600);
    const root = folder();
    dispatch(root, "a", "call-1");
    take(root, "a");
    // One long silent tool call: the session's own lease ran out, the
    // dispatch's holds.
    const silent = at(45);
    expect(take(root, "b", { now: silent })).toEqual([]);
    expect(
      dispatch(root, "b", "call-2", "acme", silent).full.map(
        ({ holder }) => holder.run,
      ),
    ).toEqual(["acme/app/a"]);
    // Signs of life renew it; only a crash's silence frees it.
    expect(renewLeases(root, "a", at(50))).toBe(1);
    const renewed = new Date(at(50).getTime() + 3_599_000);
    expect(dispatch(root, "b", "call-2", "acme", renewed).full).toHaveLength(1);
    const lapsed = new Date(at(50).getTime() + 3_600_000);
    expect(dispatch(root, "b", "call-2", "acme", lapsed).full).toEqual([]);
  });
});

describe("renewal", () => {
  const start = Date.parse("2026-01-01T00:00:00Z");
  const seconds = (count: number) => new Date(start + count * 1000);

  function claimed() {
    const directory = folder();
    for (const call of ["call-1", "call-2"])
      admitLeases(directory, {
        session: "s1",
        run: "r",
        now: seconds(0),
        claims: [
          {
            limit: { id: "per-customer", max: 1, count: "dispatches" },
            value: call,
            call,
          },
        ],
        counted: [],
      });
    return directory;
  }

  test("a sign of life within a minute of the last renewal writes nothing and takes no lock", () => {
    const directory = claimed();
    const file = join(directory, "leases.json");
    const written = readFileSync(file, "utf8");
    // Another nodrail holds the lock: renewals with nothing due never wait on it.
    writeFileSync(`${file}.lock`, "");
    for (let second = 1; second < RENEW_SECONDS; second += 7)
      expect(renewLeases(directory, "s1", seconds(second))).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(written);
    rmSync(`${file}.lock`);
    expect(renewLeases(directory, "s1", seconds(RENEW_SECONDS))).toBe(2);
    expect(renewLeases(directory, "other", seconds(600))).toBe(0);
  });

  test("many parallel hook processes renew a due session once, without a lock timeout", async () => {
    const directory = claimed();
    const file = join(directory, "leases.json");
    const script = join(directory, "renew.mts");
    writeFileSync(
      script,
      `import { renewLeases } from ${JSON.stringify(pathToFileURL(leases).href)};
const [directory, now] = process.argv.slice(2);
console.log(renewLeases(directory, "s1", new Date(Number(now))));
`,
    );
    const renewAll = async (at: number) => {
      const answers = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          run(process.execPath, [
            "--import",
            tsx,
            script,
            directory,
            String(start + (at + index) * 1000),
          ]),
        ),
      );
      return answers.reduce((sum, { stdout }) => sum + Number(stdout), 0);
    };
    expect(await renewAll(120)).toBe(2);
    const before = readFileSync(file, "utf8");
    expect(await renewAll(140)).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(before);
  }, 60_000);
});

test("hooks that write the store while others read it lose no lease, and fail none", async () => {
  const root = folder();
  const file = join(root, "leases.json");
  const done = join(root, "done");
  const script = join(root, "hook.mts");
  // A reader keeps the file open most of the time: on Windows the store
  // can't be replaced meanwhile.
  writeFileSync(
    script,
    `import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { admitLeases, releaseLeases } from ${JSON.stringify(pathToFileURL(leases).href)};
const [root, file, done, name] = process.argv.slice(2);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (name.startsWith("reader")) {
  while (!existsSync(done)) {
    let fd;
    try {
      fd = openSync(file, "r");
    } catch {
      continue;
    }
    pause(3);
    const text = readFileSync(fd, "utf8");
    closeSync(fd);
    JSON.parse(text);
    pause(1);
  }
} else {
  const limit = { id: "shared", max: 6, count: "sessions" };
  const admit = () => admitLeases(root, {
    session: name, run: name, now: new Date(), counted: ["shared"],
    claims: [{ limit, value: "all" }],
  });
  for (let turn = 0; turn < 10; turn++) {
    if (admit().full.length) throw new Error("refused under the limit");
    if (releaseLeases(root, { session: name }) !== 1) throw new Error("lease lost");
  }
  if (admit().full.length) throw new Error("refused under the limit");
}
`,
  );
  const start = (name: string) =>
    run(process.execPath, ["--import", tsx, script, root, file, done, name]);
  const names = Array.from({ length: 6 }, (_, index) => `writer-${index}`);
  const readers = Promise.all(["reader-a", "reader-b"].map(start));
  const wrote = await Promise.allSettled(names.map(start));
  writeFileSync(done, "");
  await readers;
  expect(
    wrote.flatMap((each) =>
      each.status === "rejected" ? [String(each.reason)] : [],
    ),
  ).toEqual([]);
  const held = JSON.parse(readFileSync(file, "utf8")) as {
    leases: { run: string }[];
  };
  expect(held.leases.map((lease) => lease.run).sort()).toEqual(names);
  expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
}, 60_000);

describe("leases an earlier nodrail kept", () => {
  const legacyRoot = () => {
    const root = folder();
    mkdirSync(join(root, "leases"));
    return root;
  };
  const ref = (id: string) => sessionRef(id);
  const sha = (text: string) =>
    createHash("sha256").update(text, "utf8").digest("hex");
  const keyLimits = [{ id: "solo", key: "issue" }];

  test("are carried into the store once, in their order, then deleted", () => {
    const root = legacyRoot();
    const keyFile = join(root, "leases", "key-0123456789abcdef.json");
    writeFileSync(
      keyFile,
      JSON.stringify({
        key: "issue=ENG-1",
        holders: [
          {
            session: ref("a"),
            run: "acme/app/a",
            seen: at(0).toISOString(),
            expires: at(10).toISOString(),
          },
        ],
      }),
    );
    writeFileSync(`${keyFile}.lock`, "");
    const group = legacyGroup("per-customer", "customer_ref", "acme");
    writeFileSync(
      join(root, "dispatch-leases.json"),
      JSON.stringify({
        entries: [
          {
            group,
            call: sha("x"),
            tool_call: sha("call-1"),
            session: sha("a"),
            attempt: sha("attempt-1"),
            started_at: at(0).toISOString(),
            unknown_after: at(60).toISOString(),
            ref: ref("a").slice(0, 12),
            limit: "per-customer",
            seen_at: at(0).toISOString(),
          },
        ],
      }),
    );
    // The value a session held before the update is still held.
    expect(holders(take(root, "b", { now: at(1), keyLimits }))).toEqual([
      ["solo", 1, "acme/app/a"],
    ]);
    // The files are gone; an earlier nodrail's lock file is its own.
    expect(readdirSync(root).sort()).toEqual(["leases", "leases.json"]);
    expect(readdirSync(join(root, "leases"))).toEqual([
      "key-0123456789abcdef.json.lock",
    ]);
    // So is the dispatch, matched by the digest it was grouped by.
    const perCustomer: LeaseLimit = {
      id: "per-customer",
      max: 1,
      count: "dispatches",
    };
    const full = admitLeases(root, {
      session: "b",
      run: "acme/app/b",
      now: at(2),
      claims: [
        { limit: perCustomer, value: "acme", call: "call-2", legacy: group },
      ],
      counted: [],
    }).full;
    expect(full.map(({ holder }) => holder.session)).toEqual([ref("a")]);
    // Its outcome gives it back as any other.
    expect(releaseLeases(root, { session: "a", call: "call-1" })).toBe(1);
  });

  test("a release before any count still finds them", () => {
    const root = legacyRoot();
    writeFileSync(
      join(root, "dispatch-leases.json"),
      JSON.stringify({
        entries: [
          {
            group: sha("g"),
            call: sha("x"),
            tool_call: sha("call-1"),
            session: sha("a"),
            attempt: sha("t"),
            started_at: at(0).toISOString(),
            unknown_after: at(60).toISOString(),
            limit: "per-customer",
          },
        ],
      }),
    );
    expect(releaseLeases(root, { session: "a" })).toBe(1);
    expect(readdirSync(root)).toEqual(["leases"]);
  });
});
