import { execFile } from "node:child_process";
import {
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
  RENEW_SECONDS,
  admitLeases,
  listLeases,
  releaseLeases,
  renewLeases,
  type LeaseLimit,
} from "../src/lease-store.ts";
import { sessionRef } from "../src/session-ref.ts";

// The one local store a run limit counts in without a control plane: by
// (limit, value), held by a session or one of its dispatches, under one
// expiry and renewal policy.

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

  test("a store that can't be read is never taken for an empty one", () => {
    const root = folder();
    writeFileSync(join(root, "leases.json"), "{not json");
    expect(() => take(root, "a")).toThrow();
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

  test("a session quiet for a lease loses its dispatches; signs of life renew them", () => {
    const root = folder();
    dispatch(root, "a", "call-1");
    expect(renewLeases(root, "a", at(9))).toBe(1);
    expect(dispatch(root, "b", "call-2", "acme", at(15)).full).toHaveLength(1);
    expect(dispatch(root, "b", "call-2", "acme", at(20)).full).toEqual([]);
  });
});

describe("renewal", () => {
  const leases = fileURLToPath(
    new URL("../src/lease-store.ts", import.meta.url),
  );
  // Resolved here: the scratch folder has no node_modules of its own.
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const run = promisify(execFile);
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
