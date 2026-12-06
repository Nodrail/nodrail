import { execFile } from "node:child_process";
import {
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, onTestFinished, test } from "vitest";
import {
  DISPATCH_RENEW_SECONDS,
  claimDispatch,
  renewDispatchSession,
} from "../src/dispatch-leases.ts";

// A session's signs of life renew its grouped dispatch leases at most once
// a minute, so parallel subagents firing many hook events don't queue on
// the lease file's lock.

const leases = fileURLToPath(
  new URL("../src/dispatch-leases.ts", import.meta.url),
);
// Resolved here: the scratch folder has no node_modules of its own.
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const run = promisify(execFile);
const start = Date.parse("2026-01-01T00:00:00Z");
const at = (seconds: number) => new Date(start + seconds * 1000);

function claimed() {
  const directory = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-renew-")),
  );
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  for (const call of ["call-1", "call-2"])
    claimDispatch(directory, {
      limit: "one-per-customer",
      field: "customer_ref",
      value: call,
      callId: call,
      sessionId: "s1",
      max: 1,
      now: at(0),
      attemptId: call,
    });
  return directory;
}

/** One hook process renewing the session at a moment; fails on its error. */
const renewIn = (directory: string, script: string, seconds: number) =>
  run(process.execPath, [
    "--import",
    tsx,
    script,
    directory,
    String(start + seconds * 1000),
  ]);

test("a sign of life within a minute of the last renewal writes nothing and takes no lock", () => {
  const directory = claimed();
  const file = join(directory, "dispatch-leases.json");
  const written = readFileSync(file, "utf8");
  // A live hook holds the lock: renewals with nothing due never wait on it.
  writeFileSync(`${file}.lock`, "");
  for (let second = 1; second < DISPATCH_RENEW_SECONDS; second += 7)
    expect(renewDispatchSession(directory, "s1", at(second))).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(written);
  rmSync(`${file}.lock`);
  // Once due, one renewal rewrites both of the session's leases.
  expect(
    renewDispatchSession(directory, "s1", at(DISPATCH_RENEW_SECONDS)),
  ).toBe(2);
  expect(renewDispatchSession(directory, "other", at(600))).toBe(0);
});

test("many parallel hook processes renew a due session once, without a lock timeout", async () => {
  const directory = claimed();
  const file = join(directory, "dispatch-leases.json");
  const script = join(directory, "renew.mts");
  writeFileSync(
    script,
    `import { renewDispatchSession } from ${JSON.stringify(pathToFileURL(leases).href)};
const [directory, now] = process.argv.slice(2);
console.log(renewDispatchSession(directory, "s1", new Date(Number(now))));
`,
  );
  const renewAll = async (seconds: number) => {
    const answers = await Promise.all(
      // Each process at its own moment, a second apart, as real events are.
      Array.from({ length: 8 }, (_, index) =>
        renewIn(directory, script, seconds + index),
      ),
    );
    // A lock timeout would have failed its process, and so the test.
    return answers.reduce((sum, { stdout }) => sum + Number(stdout), 0);
  };
  // Due: whichever process takes the lock first renews; the rest find it fresh.
  expect(await renewAll(120)).toBe(2);
  const before = snapshot(file);
  // Within the minute after, none of them writes.
  expect(await renewAll(140)).toBe(0);
  expect(snapshot(file)).toEqual(before);
}, 60_000);

/** The file's modification time and text, read through one descriptor. */
function snapshot(file: string): [number, string] {
  const fd = openSync(file, "r");
  try {
    return [fstatSync(fd).mtimeMs, readFileSync(fd, "utf8")];
  } finally {
    closeSync(fd);
  }
}
