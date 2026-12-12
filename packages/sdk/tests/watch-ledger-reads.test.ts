// What reads the ledger of a run audit mode recorded: records only, so one a
// later nodrail wrote still reads, and no name in it reaches a terminal raw;
// and what a watched call costs to place and read.
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { readRuns, record, runFile } from "../src/ledger.ts";
import { cli } from "./run-cli.ts";
import { hookAnswer } from "./support/hook-answers.ts";
import { watchedRepo } from "./support/watched-repo.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

afterEach(() => vi.unstubAllEnvs());

const RULES = `
- required_engine_version: 3
- rule: Anything in the shell
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- rule: No pushes
  id: no-push
  command: { prefix: git push }
  effect: deny
- gate: Review before a commit
  id: review-before-commit
  command: { prefix: git commit }
  requires:
    - { agent: reviewer, verdict: ship }
  otherwise: deny
`;

const at = "2026-12-12T10:00:00.000Z";
const WATCHED = {
  type: "run.watched",
  step: null,
  agent: "main",
  at,
  tool: "shell",
  operation: "command.run",
  outcome: "deny",
  rule: "no-push",
  reason: "rule",
} as const;
/** As a later nodrail might write them. */
const LATER = [
  { ...WATCHED, reason: "moon_phase", phase: "full" },
  {
    type: "run.unreachable",
    step: null,
    agent: "main",
    at,
    tool: "shell",
    operation: "command.run",
    entries: ["heavy"],
    reason: "solar_flare",
  },
];

const ls = { command: "ls" };
type Repo = ReturnType<typeof watchedRepo>;
const runOf = (r: Repo) => readRuns(r.ledger)[0]!.run;
const append = (r: Repo, run: string, event: object) =>
  appendFileSync(runFile(r.ledger, run), `${JSON.stringify({ run, event })}\n`);
const runs = (r: Repo, ...args: string[]) => {
  vi.stubEnv("NODRAIL_LEDGER", r.ledger);
  return cli(["runs", ...args]).finally(() => vi.unstubAllEnvs());
};

describe("records a later nodrail wrote", () => {
  test("are listed and shown, and an enforcing hook still decides", async () => {
    const r = watchedRepo(RULES, "on");
    await r.call("Bash", ls);
    const run = runOf(r);
    for (const event of LATER) append(r, run, event);
    const listed = await runs(r, "list");
    expect(listed).toMatchObject({ code: 0, stderr: "" });
    expect(listed.stdout).toContain("3 events");
    const shown = await runs(r, "show", run);
    expect(shown.stdout).toContain("(moon_phase no-push)");
    expect(shown.stdout).toContain("(past heavy)");
    const decide = async (command: string) =>
      hookAnswer((await r.call("Bash", { command })).stdout).permissionDecision;
    expect(await decide("ls")).toBe("allow");
    expect(await decide("git push")).toBe("deny");
  });

  test("are never written by this one", () => {
    const r = watchedRepo(RULES);
    for (const event of LATER)
      expect(() => record(r.ledger, "feat/x", event as never)).toThrow();
    const endless = { ...WATCHED, reason: "r".repeat(65) };
    append(r, "feat/y", WATCHED);
    append(r, "feat/y", endless);
    expect(() => readRuns(r.ledger)).toThrow("can't be read");
  });

  test("a record a decision reads stays strict", async () => {
    const r = watchedRepo(RULES, "on");
    await r.call("Bash", ls);
    const action = r.events().find((event) => event.type === "action")!;
    append(r, runOf(r), { ...action, phase: "full" });
    const answer = await r.call("Bash", ls);
    expect(hookAnswer(answer.stdout).permissionDecision).toBe("deny");
  });
});

test("a name with terminal escapes is shown as plain characters", async () => {
  const r = watchedRepo(RULES);
  const run = "feat/\u001b[31mx";
  record(r.ledger, run, { ...WATCHED, call: "src/\u001b[2Ja\u009b1m\nb.ts" });
  const shown = await runs(r, "show", run);
  const listed = await runs(r, "list");
  expect(shown.stdout).toContain("[src/\\u001b[2Ja\\u009b1m\\u000ab.ts]");
  expect(listed.stdout).toContain("feat/\\u001b[31mx  ");
  const missing = await runs(r, "show", "\u001b[2J");
  expect(missing.code).toBe(1);
  // Only line breaks are left of what a terminal acts on.
  for (const { stdout, stderr } of [shown, listed, missing])
    expect(
      [...(stdout + stderr)].filter((c) => c !== "\n" && /\p{Cc}/u.test(c)),
    ).toEqual([]);
});

describe("what a watched call costs", () => {
  /** Git processes, and reads of the run's ledger, one call starts. */
  async function cost(enforce: "on" | "watch", tool: string, input: object) {
    const r = watchedRepo(RULES, enforce);
    await r.call("Bash", ls);
    const trace = join(mkdtempSync(join(tmpdir(), "nodrail-trace-")), "git");
    vi.stubEnv("GIT_TRACE2_EVENT", trace);
    const file = runFile(r.ledger, runOf(r));
    vi.mocked(readFileSync).mockClear();
    await r.call(tool, input);
    const reads = vi
      .mocked(readFileSync)
      .mock.calls.filter(([path]) => path === file).length;
    vi.unstubAllEnvs();
    const git = readFileSync(trace, "utf8")
      .split("\n")
      .filter((line) => line.includes('"event":"start"')).length;
    return { git, reads };
  }

  test.each([
    ["Bash", { command: "git push" }],
    ["Write", { file_path: "src/a.ts", content: "a" }],
  ])("%s: no more than an enforced one's", async (tool, input) => {
    const enforced = await cost("on", tool, input);
    const watched = await cost("watch", tool, input);
    expect(watched.git).toBeLessThanOrEqual(enforced.git);
    expect(watched.reads).toBeLessThanOrEqual(enforced.reads);
  });
});
