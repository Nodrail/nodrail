// `nodrail runs receipts`: this machine's run ledger, with no login and no
// connection, filtered by agent, verdict, time and count.
import { mkdirSync, mkdtempSync } from "node:fs";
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
  const cwd = mkdtempSync(join(tmpdir(), "nodrail-receipts-"));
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
    reason: "two tests time out\u001b[2J on CI",
    lesson: "run the slow suite first",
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

describe("nodrail runs receipts", () => {
  test("lists the ledger's receipts newest first, with their notes, offline", async () => {
    const { cwd, env } = ledger();
    const io = fakeIo({ cwd, env });
    expect(await io.run("runs", "receipts")).toBe(0);
    const text = io.stdout();
    expect(text.indexOf("reviewer")).toBeLessThan(text.indexOf("qa "));
    expect(text).toContain("invalid receipt");
    expect(text).toContain("issue summary: required");
    expect(text).toContain("reason: two tests time out");
    expect(text).toContain("lesson: run the slow suite first");
    // What an agent wrote can't move the terminal.
    expect(text).not.toContain("\u001b");
    expect(io.stderr()).toBe("");
  });

  test("filters by agent, verdict, time and count, as JSON", async () => {
    const { cwd, env } = ledger();
    const steps = async (...flags: string[]) => {
      const io = fakeIo({ cwd, env });
      expect(await io.run("runs", "receipts", "--json", ...flags)).toBe(0);
      return (JSON.parse(io.stdout()) as { step: string }[]).map(
        (item) => item.step,
      );
    };
    expect(await steps("--agent", "QA")).toEqual(["qa-1", "qa-0"]);
    expect(await steps("--verdict", "none")).toEqual(["rev-1"]);
    expect(await steps("--agent", "qa", "--since", "7d")).toEqual(["qa-1"]);
    expect(await steps("--limit", "1")).toEqual(["rev-1"]);
    const io = fakeIo({ cwd, env });
    await io.run("runs", "receipts", "--json", "--agent", "qa", "--limit", "1");
    expect(JSON.parse(io.stdout())[0]).toMatchObject({
      run: "app/feat-a",
      verdict: "fail",
      findings: ["tests"],
      usage: { tokens: 1200 },
      reason: "two tests time out\u001b[2J on CI",
    });
  });

  test("an empty ledger says so", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "nodrail-receipts-"));
    const io = fakeIo({ cwd, env: { NODRAIL_LEDGER: join(cwd, "none") } });
    expect(await io.run("runs", "receipts")).toBe(0);
    expect(io.stdout()).toContain("No receipts in");
  });

  test.each([
    [["runs", "receipts", "--since", "last week"], "--since"],
    [["runs", "receipts", "--limit", "0"], "--limit"],
    [["runs", "receipts", "--verdict", "Not Sure"], "--verdict"],
    [["runs", "receipts", "--q", "x"], "doesn't take --q"],
    [["runs", "--since", "7d"], "go with `nodrail runs receipts`"],
    [["runs", "others"], "Usage: nodrail runs"],
  ])("%j is a usage error", async (argv, message) => {
    expect(() => checkDocumentedCommand(argv)).toThrow(message);
    const io = fakeIo();
    expect(await io.run(...argv)).toBe(2);
    expect(io.stderr()).toContain(message);
  });
});
