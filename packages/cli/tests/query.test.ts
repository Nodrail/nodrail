// `nodrail runs query`: the step query over this machine's run ledger, with
// no login and no connection, or over Cloud with --source cloud.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { record } from "@nodrail/sdk/ledger";
import { checkDocumentedCommand } from "../src/cli.ts";
import { fakeIo } from "./support/fake-io.ts";

const hoursAgo = (hours: number) =>
  new Date(Date.now() - hours * 3_600_000).toISOString();

/** A ledger in its own folder (NODRAIL_LEDGER): never the person's ~/.nodrail. */
function ledger() {
  const cwd = mkdtempSync(join(tmpdir(), "nodrail-query-"));
  const runs = join(cwd, "runs");
  mkdirSync(runs);
  record(runs, "app/feat-a", {
    type: "step.finished",
    step: "qa-1",
    agent: "qa",
    at: hoursAgo(2),
    verdict: "fail",
    findings: ["tests"],
    usage: { tokens: 1200 },
    // reason and lesson are fields its receipt contract declares.
    receipt: {
      name: "qa",
      contract: `sha256:${"b".repeat(64)}`,
      state: "valid",
      via: "stop",
      value: {
        verdict: "fail",
        reason: "two tests time out\u001b[2J on CI",
        lesson: "run the slow suite first",
      },
      findings: 1,
      issues: [],
      reason: null,
    },
  });
  record(runs, "app/feat-a", {
    type: "step.finished",
    step: "rev-1",
    agent: "reviewer",
    at: hoursAgo(1),
    verdict: null,
    findings: [],
    usage: {},
    receipt: {
      name: "reviewer",
      contract: `sha256:${"a".repeat(64)}`,
      state: "invalid",
      via: "stop",
      value: null,
      findings: null,
      issues: [{ path: "summary", code: "required" }],
      reason: "summary: required",
    },
  });
  record(runs, "app/feat-b", {
    type: "step.finished",
    step: "qa-0",
    agent: "qa",
    at: hoursAgo(24 * 10),
    verdict: "pass",
    findings: [],
    usage: {},
  });
  return { cwd, env: { NODRAIL_LEDGER: runs } };
}

describe("nodrail runs query", () => {
  test("counts the ledger's steps by any field, and lists them with their values, offline", async () => {
    const { cwd, env } = ledger();
    const io = fakeIo({ cwd, env });
    expect(
      await io.run("runs", "query", "--group-by", "agent", "--list", "5"),
    ).toBe(0);
    const text = io.stdout();
    expect(text).toContain("local · last 30d");
    expect(text).toMatch(/qa\s+2/);
    expect(text).toMatch(/reviewer\s+1/);
    expect(text.indexOf("reviewer  no verdict")).toBeLessThan(
      text.indexOf("qa  fail"),
    );
    expect(text).toContain('reason: "two tests time out');
    expect(text).toContain('lesson: "run the slow suite first"');
    // What an agent wrote can't move the terminal.
    expect(text).not.toContain("\u001b");
    expect(io.stderr()).toBe("");
  });

  test("filters by agent, field, window and measures, as JSON", async () => {
    const { cwd, env } = ledger();
    const answer = async (...flags: string[]) => {
      const io = fakeIo({ cwd, env });
      expect(await io.run("runs", "query", "--json", ...flags)).toBe(0);
      return JSON.parse(io.stdout()) as {
        rows: { group: unknown; values: Record<string, unknown> }[];
      };
    };
    expect((await answer("--agent", "QA")).rows).toEqual([
      { group: null, values: { count: 2 } },
    ]);
    expect((await answer("--agent", "QA", "--since", "7d")).rows).toEqual([
      { group: null, values: { count: 1 } },
    ]);
    expect(
      (await answer("--agent", "qa", "--since", "30d", "--group-by", "verdict"))
        .rows,
    ).toEqual([
      { group: "fail", values: { count: 1 } },
      { group: "pass", values: { count: 1 } },
    ]);
    expect(
      (await answer("--where", "state=invalid", "--group-by", "agent")).rows,
    ).toEqual([{ group: "reviewer", values: { count: 1 } }]);
    // Repeat a path for more values; a value is taken whole, commas and all.
    expect(
      (await answer("--where", "verdict=fail", "--where", "verdict=pass")).rows,
    ).toEqual([{ group: null, values: { count: 2 } }]);
    expect((await answer("--where", "verdict=fail,pass")).rows).toEqual([]);
    expect(
      (await answer("--measure", "count", "--measure", "sum(usage.tokens)"))
        .rows,
    ).toEqual([
      { group: null, values: { count: 3, "sum(usage.tokens)": 1200 } },
    ]);
  });

  test("per_merged is null on this machine, and the answer says why", async () => {
    const { cwd, env } = ledger();
    const io = fakeIo({ cwd, env });
    expect(
      await io.run("runs", "query", "--measure", "per_merged(usage.usd)"),
    ).toBe(0);
    expect(io.stdout()).toContain("the run ledger knows no pull requests");
  });

  test("a saved query runs by name, with flags added over it", async () => {
    const { cwd, env } = ledger();
    writeFileSync(
      join(cwd, "nodrail.yaml"),
      "kind: nodrail/project\nqueries:\n  scorecard: { group_by: agent, measures: [count] }\n",
    );
    const io = fakeIo({ cwd, env });
    expect(
      await io.run("runs", "query", "scorecard", "--json", "--agent", "qa"),
    ).toBe(0);
    expect(JSON.parse(io.stdout())).toMatchObject({
      group_by: "agent",
      rows: [{ group: "qa", values: { count: 2 } }],
    });
    const missing = fakeIo({ cwd, env });
    expect(await missing.run("runs", "query", "nope")).toBe(2);
    expect(missing.stderr()).toContain('no query called "nope"');
  });

  test("an empty ledger says so", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "nodrail-query-"));
    const io = fakeIo({ cwd, env: { NODRAIL_LEDGER: join(cwd, "none") } });
    expect(await io.run("runs", "query")).toBe(0);
    expect(io.stdout()).toContain("No finished steps match.");
  });

  test.each([
    [["runs", "query", "--q", "x"], "doesn't take --q"],
    [["runs", "--since", "7d"], "goes with `nodrail runs query`"],
    [["runs", "query", "--source", "both"], "--source takes local or cloud"],
    [["runs", "others"], "Usage: nodrail runs query"],
  ])("%j is a usage error", async (argv, message) => {
    expect(() => checkDocumentedCommand(argv)).toThrow(message);
    const io = fakeIo();
    expect(await io.run(...argv)).toBe(2);
    expect(io.stderr()).toContain(message);
  });

  test.each([
    [["runs", "query", "--since", "last week"], "since"],
    [["runs", "query", "--measure", "avg(x)"], "measures"],
    [["runs", "query", "--where", "verdict"], "--where takes name=value"],
  ])("%j is refused before reading", async (argv, message) => {
    const cwd = mkdtempSync(join(tmpdir(), "nodrail-query-"));
    const io = fakeIo({ cwd, env: { NODRAIL_LEDGER: join(cwd, "none") } });
    expect(await io.run(...argv)).toBe(2);
    expect(io.stderr()).toContain(message);
  });
});
