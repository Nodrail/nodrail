// `nodrail stop` and `nodrail resume`: a person stops a local run in its
// ledger, every call in it is then denied by the hook until it is resumed,
// and a connected folder's runs are left to the control plane.
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, test } from "vitest";
import { spoolFolder } from "@nodrail/sdk/command-line";
import {
  MAX_EVENTS,
  latestStop,
  readRun,
  record,
  runFile,
} from "@nodrail/sdk/ledger";
import { fakeIo } from "./support/fake-io.ts";

const GIT_TESTS = 30_000;

function repository(branch = "feature/stop") {
  const cwd = mkdtempSync(join(tmpdir(), "nodrail-stop-"));
  spawnSync("git", ["init", "-q", "-b", branch], { cwd });
  return {
    cwd,
    ledger: join(cwd, ".git", "nodrail", "runs"),
    run: `${basename(cwd)}/${branch}`,
  };
}

describe("nodrail stop and resume", { timeout: GIT_TESTS }, () => {
  test("a run too long to decide on can still be stopped and resumed", async () => {
    const at = repository();
    record(at.ledger, at.run, {
      type: "step.started",
      step: "s",
      agent: "dev",
      at: "2026-12-12T10:00:00.000Z",
    });
    const file = runFile(at.ledger, at.run);
    appendFileSync(file, readFileSync(file, "utf8").repeat(MAX_EVENTS));
    for (const args of [["stop", "--reason", "it loops"], ["resume"]]) {
      const io = fakeIo({ cwd: at.cwd });
      expect(await io.run(...args), io.stderr()).toBe(0);
      expect(io.stdout()).toMatch(/^(Stopped|Resumed) run /);
    }
  });

  test("stops the folder's run with a reason, once; resume lets it go on", async () => {
    const at = repository();
    const first = fakeIo({ cwd: at.cwd });
    expect(
      await first.run("stop", "--reason", "it loops on the same test"),
    ).toBe(0);
    expect(first.stdout()).toBe(
      `Stopped run ${at.run}: it loops on the same test\nEvery call in it is denied until a person runs \`nodrail resume ${at.run}\`.`,
    );
    expect(latestStop(readRun(at.ledger, at.run))).toMatchObject({
      by: "person",
      reason: "it loops on the same test",
    });
    const again = fakeIo({ cwd: at.cwd });
    expect(await again.run("stop", "--reason", "another", "--json")).toBe(0);
    expect(JSON.parse(again.stdout())).toEqual({
      run: at.run,
      changed: false,
      stopped: {
        at: expect.any(String),
        by: "person",
        reason: "it loops on the same test",
      },
    });
    const resumed = fakeIo({ cwd: at.cwd });
    expect(await resumed.run("resume")).toBe(0);
    expect(resumed.stdout()).toBe(
      `Resumed run ${at.run}: the rules decide its calls again.`,
    );
    expect(latestStop(readRun(at.ledger, at.run))).toBeNull();
    const idle = fakeIo({ cwd: at.cwd });
    expect(await idle.run("resume", "--json")).toBe(0);
    expect(JSON.parse(idle.stdout())).toEqual({
      run: at.run,
      changed: false,
      stopped: null,
    });
  });

  test("a run can be named, as an argument or with --run", async () => {
    const at = repository("main");
    mkdirSync(at.ledger, { recursive: true });
    record(at.ledger, "billing-fix", {
      type: "step.started",
      step: "s1",
      agent: "dev",
      at: new Date().toISOString(),
    });
    const named = fakeIo({ cwd: at.cwd });
    expect(await named.run("stop", "billing-fix", "--reason", "x")).toBe(0);
    expect(latestStop(readRun(at.ledger, "billing-fix"))?.reason).toBe("x");
    const flag = fakeIo({ cwd: at.cwd });
    expect(await flag.run("resume", "--run", "billing-fix")).toBe(0);
    expect(latestStop(readRun(at.ledger, "billing-fix"))).toBeNull();
  });

  test("a named run the ledger doesn't have is refused, and nothing is written", async () => {
    const at = repository();
    const typo = fakeIo({ cwd: at.cwd });
    expect(await typo.run("stop", "nope/run", "--reason", "x")).toBe(1);
    expect(typo.stderr()).toContain(
      "There is no run nope/run in this folder's ledger, so nothing was stopped. `nodrail-policy runs` lists its runs; leave the name out for this branch's run.",
    );
    const resume = fakeIo({ cwd: at.cwd });
    expect(await resume.run("resume", "--run", "nope/run")).toBe(1);
    expect(resume.stderr()).toContain("so nothing was resumed");
    expect(readRun(at.ledger, "nope/run")).toEqual([]);
    expect(readRun(at.ledger, at.run)).toEqual([]);
  });

  test.each([
    [["stop"], "Usage: nodrail stop [<run>] --reason <text>"],
    [["stop", "--reason", "  "], "Usage: nodrail stop [<run>] --reason <text>"],
    [
      ["stop", "a", "b", "--reason", "x"],
      "Usage: nodrail stop [<run>] --reason <text>",
    ],
    [["resume", "a", "--run", "b"], "Usage: nodrail resume [<run>]"],
    [
      ["resume"],
      "There is no run here to resume: name it, as `nodrail-policy runs` lists it, or use --run.",
    ],
    [["resume", "--reason", "x"], "`nodrail resume` doesn't take --reason."],
  ])("refuses %j", async (argv, message) => {
    // On the default branch with no session there is no run to infer.
    const at = repository("main");
    const io = fakeIo({ cwd: at.cwd });
    expect(await io.run(...argv)).toBe(2);
    expect(io.stderr()).toContain(message);
  });

  test("a connected folder's runs are stopped in the console; nothing is written", async () => {
    const at = repository();
    writeFileSync(
      join(at.cwd, "nodrail.yaml"),
      "connect:\n  decide: cloud\n  url: https://nodrail.example\n  workspace: acme\n  environment: development\n",
    );
    const io = fakeIo({ cwd: join(at.cwd) });
    expect(await io.run("stop", "--reason", "x")).toBe(1);
    expect(io.stderr()).toContain(
      "This folder is connected to https://nodrail.example, which holds its runs' stops. Stop the run in the console (Activity → Runs), or with PATCH /api/v1/runs/{id}/stop.",
    );
    expect(readRun(at.ledger, at.run)).toEqual([]);
    const resume = fakeIo({ cwd: at.cwd });
    expect(await resume.run("resume")).toBe(1);
    expect(resume.stderr()).toContain("/api/v1/runs/{id}/resume");
  });

  test("in a connected folder, resume lifts a guard's stop the control plane never took", async () => {
    const at = repository();
    writeFileSync(
      join(at.cwd, "nodrail.yaml"),
      "connect:\n  decide: cloud\n  url: https://nodrail.example\n  workspace: acme\n  environment: development\n",
    );
    mkdirSync(at.ledger, { recursive: true });
    record(at.ledger, at.run, {
      type: "run.stopped",
      at: "2026-11-28T10:00:00.000Z",
      by: "guard",
      guard: "no-repeats",
      reason:
        "guard no-repeats: shell ran with the same input 2 times in a row (limit 2)",
    });
    const io = fakeIo({ cwd: at.cwd });
    expect(await io.run("resume")).toBe(0);
    expect(io.stdout()).toBe(
      `Resumed run ${at.run}: the rules decide its calls again.`,
    );
    expect(latestStop(readRun(at.ledger, at.run))).toBeNull();
    expect(readRun(at.ledger, at.run).at(-1)).toMatchObject({
      type: "run.resumed",
      by: "person",
    });
    // Nothing is pending now: the control plane holds the run's stops again.
    const again = fakeIo({ cwd: at.cwd });
    expect(await again.run("resume")).toBe(1);
    expect(again.stderr()).toContain("/api/v1/runs/{id}/resume");
    // A stop handed over to the control plane is resumed there, not here.
    record(at.ledger, at.run, {
      type: "run.stopped",
      at: "2026-11-28T10:05:00.000Z",
      by: "guard",
      guard: "no-repeats",
      reason: "guard no-repeats: again",
    });
    record(at.ledger, at.run, {
      type: "run.resumed",
      at: "2026-11-28T10:05:01.000Z",
      by: "control_plane",
    });
    const handed = fakeIo({ cwd: at.cwd });
    expect(await handed.run("resume")).toBe(1);
    expect(handed.stderr()).toContain("/api/v1/runs/{id}/resume");
  });

  test("a local project's nodrail.yaml doesn't count as connected", async () => {
    const at = repository();
    writeFileSync(join(at.cwd, "nodrail.yaml"), "team: desk\n");
    const io = fakeIo({ cwd: at.cwd });
    expect(await io.run("stop", "--reason", "x")).toBe(0);
    writeFileSync(join(at.cwd, "nodrail.yaml"), "connect: [\n");
    expect(await fakeIo({ cwd: at.cwd }).run("resume")).toBe(0);
  });

  test("where the project reports, who stopped and resumed the run is queued, never why", async () => {
    const at = repository();
    writeFileSync(join(at.cwd, "nodrail.yaml"), "team: desk\n");
    mkdirSync(join(at.cwd, ".nodrail"));
    const file = join(at.cwd, ".nodrail", "telemetry.json");
    writeFileSync(file, "{}");
    // The sender is a script that does nothing: the spans stay queued.
    const idle = join(at.cwd, "idle.cjs");
    writeFileSync(idle, "");
    const home = mkdtempSync(join(tmpdir(), "nodrail-home-"));
    const stop = fakeIo({ cwd: at.cwd, home, self: [idle] });
    expect(
      await stop.run("stop", "--reason", "a secret reason, kept here"),
    ).toBe(0);
    expect(
      await fakeIo({ cwd: at.cwd, home, self: [idle] }).run("resume"),
    ).toBe(0);
    const spans = readFileSync(
      join(spoolFolder(home, file), "spool.jsonl"),
      "utf8",
    );
    const attributes = spans
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          (JSON.parse(line) as { attributes: Record<string, string> })
            .attributes,
      );
    expect(attributes).toEqual([
      expect.objectContaining({
        "nodrail.run.event": "run.stopped",
        "nodrail.stop.by": "person",
        "nodrail.agent": "main",
      }),
      expect.objectContaining({
        "nodrail.run.event": "run.resumed",
        "nodrail.stop.by": "person",
      }),
    ]);
    expect(spans).not.toContain("secret");
    expect(spans).not.toContain(at.run);
  });
});
