import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { keyLeaseFile, leaseKey, releaseKeyLeases } from "../src/key-leases.ts";

// The local leases a run limit per key keeps without a control plane.

function folder() {
  const root = mkdtempSync(join(tmpdir(), "nodrail-leases-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 9, minutes));
const one = { id: "solo", max: 1 };
const two = { id: "pair", max: 2 };

const take = (
  root: string,
  session: string,
  fields: Partial<Parameters<typeof leaseKey>[1]> = {},
) =>
  leaseKey(root, {
    key: "issue=ENG-1",
    session,
    run: `acme/app/${session}`,
    limits: [one],
    now: at(0),
    ...fields,
  });

describe("key leases", () => {
  test("the first session holds the value; the next is refused, named the oldest", () => {
    const root = folder();
    expect(take(root, "a")).toEqual([]);
    expect(take(root, "b", { now: at(2) })).toEqual([
      {
        limit: one,
        active: 1,
        holder: {
          session: "a",
          run: "acme/app/a",
          seen: at(0).toISOString(),
          expires: at(10).toISOString(),
        },
      },
    ]);
    // A refused session takes no place, and the holder renews its own.
    expect(take(root, "a", { now: at(5) })).toEqual([]);
    const file = keyLeaseFile(root, "issue=ENG-1");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      key: "issue=ENG-1",
      holders: [
        {
          session: "a",
          run: "acme/app/a",
          seen: at(5).toISOString(),
          expires: at(15).toISOString(),
        },
      ],
    });
    // The file is named by a digest, and nothing half-written is left.
    expect(file).toMatch(/leases[\\/]key-[0-9a-f]{16}\.json$/);
    expect(readdirSync(dirname(file))).toEqual([file.split(/[\\/]/).pop()]);
  });

  test("a lease that ran out is taken over", () => {
    const root = folder();
    take(root, "a");
    expect(take(root, "b", { now: at(10) })).toEqual([]);
    expect(take(root, "a", { now: at(11) })[0]?.holder.session).toBe("b");
  });

  test("a clock that moved either way can't keep the value held", () => {
    // Written by a clock a day ahead: it would end in a day.
    const ahead = folder();
    take(ahead, "a", { now: new Date(at(0).getTime() + 86_400_000) });
    expect(take(ahead, "b")).toEqual([]);
    // This clock went back an hour after the lease was written.
    const back = folder();
    take(back, "a");
    expect(
      take(back, "b", { now: new Date(at(0).getTime() - 3_600_000) }),
    ).toEqual([]);
    // Clocks a few minutes apart still agree it holds.
    const near = folder();
    take(near, "a", { now: at(8) });
    expect(take(near, "b", { now: at(1) })).toHaveLength(1);
  });

  test("a session back after its lease ran out queues behind those still live", () => {
    const root = folder();
    const warn = { id: "solo", max: 1, mode: "warn" as const };
    take(root, "a", { limits: [warn] });
    // Warned, b goes ahead behind a; a then goes quiet past its lease.
    expect(take(root, "b", { limits: [warn], now: at(5) })).toHaveLength(1);
    expect(
      take(root, "a", { limits: [warn], now: at(12) })[0]?.holder.session,
    ).toBe("b");
    expect(take(root, "b", { limits: [warn], now: at(12) })).toEqual([]);
  });

  test("each limit counts against the same holders; one that warns lets the session in", () => {
    const root = folder();
    const warn = { id: "solo", max: 1, mode: "warn" as const };
    take(root, "a", { limits: [warn, two] });
    expect(
      take(root, "b", { limits: [warn, two] }).map(({ limit }) => limit.id),
    ).toEqual(["solo"]);
    // b went ahead and counts: a third session fills the pair too.
    expect(
      take(root, "c", { limits: [warn, two] }).map(({ limit, active }) => [
        limit.id,
        active,
      ]),
    ).toEqual([
      ["solo", 2],
      ["pair", 2],
    ]);
    // b, second in line, is still warned; a isn't.
    expect(take(root, "b", { limits: [warn, two] })).toHaveLength(1);
    expect(take(root, "a", { limits: [warn, two] })).toEqual([]);
  });

  test("a session refused after a lower limit gives up its place", () => {
    const root = folder();
    take(root, "a", { limits: [two] });
    take(root, "b", { limits: [two] });
    expect(take(root, "b")).toHaveLength(1);
    expect(take(root, "c", { limits: [two] })).toEqual([]);
  });

  test("a stopped run's session has let go", () => {
    const root = folder();
    take(root, "a");
    expect(take(root, "b", { stopped: (run) => run === "acme/app/a" })).toEqual(
      [],
    );
  });

  test("ending a session gives back its leases on every value", () => {
    const root = folder();
    take(root, "a");
    take(root, "a", { key: "issue=ENG-2" });
    take(root, "b", { key: "issue=ENG-3" });
    releaseKeyLeases(root, "a");
    expect(take(root, "c")).toEqual([]);
    expect(take(root, "c", { key: "issue=ENG-2" })).toEqual([]);
    expect(take(root, "c", { key: "issue=ENG-3" })).toHaveLength(1);
    // A lease nobody holds any more is removed.
    releaseKeyLeases(root, "c");
    expect(readdirSync(join(root, "leases"))).toEqual([
      keyLeaseFile(root, "issue=ENG-3").split(/[\\/]/).pop(),
    ]);
    // Nothing to give back without leases.
    expect(() => releaseKeyLeases(folder(), "a")).not.toThrow();
  });

  test("a session gives back every lease but the values it works on now", () => {
    const root = folder();
    take(root, "a");
    take(root, "a", { key: "issue=ENG-2" });
    releaseKeyLeases(root, "a", ["issue=ENG-2"]);
    expect(take(root, "b")).toEqual([]);
    expect(take(root, "b", { key: "issue=ENG-2" })).toHaveLength(1);
  });

  test("an unreadable lease holds nothing and is replaced", () => {
    const root = folder();
    const file = keyLeaseFile(root, "issue=ENG-1");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{not json");
    expect(take(root, "a")).toEqual([]);
    writeFileSync(file, JSON.stringify({ key: "issue=ENG-1", holders: [{}] }));
    expect(take(root, "b")).toEqual([]);
    expect(take(root, "a")).toHaveLength(1);
  });
});
