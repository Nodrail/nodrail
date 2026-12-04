import { spawn } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { withFileLock } from "../src/ledger.ts";

// The lock file runs and issue leases are changed under: one holder at a
// time, even while several take back one that a dead hook left behind.

function folder() {
  const root = mkdtempSync(join(tmpdir(), "nodrail-lock-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const taker = join(import.meta.dirname, "support", "lock-taker.ts");

/** Runs a taker process; resolves with its exit code. */
const take = (args: string[]) =>
  new Promise<number | null>((done) => {
    const child = spawn(process.execPath, ["--import", "tsx", taker, ...args], {
      stdio: "ignore",
    });
    child.on("exit", done);
  });

/** Leaves a lock as a hook that died holding it would: old, or from a clock ahead. */
function abandoned(lock: string, ageMs: number) {
  writeFileSync(lock, "");
  const at = new Date(Date.now() - ageMs);
  utimesSync(lock, at, at);
}

describe("a file lock", () => {
  test("racing takers of an abandoned lock hold it one at a time", async () => {
    for (let round = 0; round < 3; round++) {
      const root = folder();
      const lock = join(root, "run.lock");
      const log = join(root, "held.log");
      abandoned(lock, 60_000);
      const start = String(Date.now() + 1500);
      const codes = await Promise.all(
        Array.from({ length: 6 }, () => take([lock, log, start, "40"])),
      );
      expect(codes).toEqual(Array(6).fill(0));
      const held = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split(" ").map(Number) as [number, number])
        .sort((a, b) => a[0] - b[0]);
      expect(held).toHaveLength(6);
      for (let index = 1; index < held.length; index++)
        expect(held[index]![0]).toBeGreaterThanOrEqual(held[index - 1]![1]);
    }
  }, 60_000);

  test("is taken back from a dead hook, whichever way the clock moved", () => {
    const root = folder();
    for (const ageMs of [60_000, -3_600_000]) {
      const lock = join(root, `${ageMs}.lock`);
      abandoned(lock, ageMs);
      expect(withFileLock(lock, "busy", () => "held")).toBe("held");
      expect(() => statSync(lock)).toThrow();
    }
  });

  test("a live one is waited for, then reported busy", () => {
    const lock = join(folder(), "live.lock");
    writeFileSync(lock, "");
    expect(() => withFileLock(lock, "Busy", () => "never")).toThrow(
      /^Busy: another hook holds /,
    );
  }, 20_000);
});
