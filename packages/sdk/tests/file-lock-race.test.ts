import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";

// Two takers of an abandoned lock, interleaved at the worst moment: the
// other one takes it back, and takes it, right after this one found it
// stale. This one must not remove the other's lock, nor hold it too.

const other = vi.hoisted(() => ({
  lock: "",
  /** Set once this taker has found the lock stale. */
  armed: true,
  holds: false,
  released: false,
  stats: 0,
  movedWhileHeld: false,
}));

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  const statSync = ((path: fs.PathLike, options?: fs.StatSyncOptions) => {
    const found = actual.statSync(path, options);
    if (path === other.lock && other.armed) {
      other.armed = false;
      // The other taker, all at once: takes the stale lock back and holds it.
      actual.unlinkSync(other.lock);
      actual.closeSync(actual.openSync(other.lock, "wx"));
      other.holds = true;
    } else if (path === other.lock && other.holds && ++other.stats > 5) {
      // A few tries later, it is done with it.
      actual.unlinkSync(other.lock);
      other.holds = false;
      other.released = true;
    }
    return found;
  }) as typeof fs.statSync;
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (from === other.lock && other.holds) other.movedWhileHeld = true;
    actual.renameSync(from, to);
  };
  return { ...actual, statSync, renameSync };
});

const { withFileLock } = await import("../src/ledger.ts");

describe("an abandoned lock taken back by two at once", () => {
  test("only one holds it; the other waits for it", () => {
    const root = fs.mkdtempSync(join(tmpdir(), "nodrail-race-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    other.lock = join(root, "run.lock");
    fs.writeFileSync(other.lock, "");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(other.lock, old, old);
    const held = withFileLock(other.lock, "busy", () => other.released);
    expect(held).toBe(true);
    expect(other.movedWhileHeld).toBe(false);
    expect(fs.existsSync(other.lock)).toBe(false);
  });
});
