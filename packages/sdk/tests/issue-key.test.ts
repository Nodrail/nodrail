// A run's issue key: declared by NODRAIL_ISSUE or a dispatch's brief, else
// read from the branch, checked strictly, and pinned in the run's ledger so
// it doesn't change mid-run. End to end through `nodrail-policy hook` in a
// scratch git repository, with the ledger where it really goes.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  DEFAULT_ISSUE_PATTERN,
  ISSUE_KEY,
  issueFromBranch,
  issueKeyOf,
  issuePatternProblem,
} from "../src/issue-key.ts";
import { currentIssue } from "../src/hook-issue.ts";
import { readRun } from "../src/ledger.ts";
import { pinIssue, pinnedIssue } from "../src/run-issue.ts";
import { runFile } from "../src/ledger.ts";
import { issueKey, namedIssue } from "../src/run-key.ts";
import type { RunEvent } from "../src/runs.ts";
import { runEvent } from "../src/runs.ts";
import { runsCommand } from "../src/runs-cli.ts";
import { runHook } from "../src/run-hook.ts";
import { issueBeforeCall, sharedIssue } from "../src/hook-issue.ts";
import { reporterOf } from "../src/hook-reporting.ts";
import { spoolFolder } from "../src/telemetry.ts";
import { compilePolicies } from "../src/yaml";
import { cli } from "./run-cli.ts";

const AT = "2026-12-01T10:00:00.000Z";

describe("what an issue key is", () => {
  test.each(["ENG-1", "ENG-123", "PROJ_7.2-15", "gh-42", "ab"])(
    "%s is one",
    (key) => expect(issueKeyOf(key)).toBe(key),
  );

  test.each([
    "",
    "E",
    "1ENG-1",
    "ENG-1-",
    "-ENG",
    "ENG 1",
    "ENG/1",
    "../x",
    "fix the login bug",
    "ÉNG-1",
    "x".repeat(65),
    42,
    null,
  ])("%j isn't one", (value) => expect(issueKeyOf(value)).toBeNull());

  test("at most 64 characters", () => {
    expect(ISSUE_KEY.test(`A${"1".repeat(63)}`)).toBe(true);
    expect(ISSUE_KEY.test(`A${"1".repeat(64)}`)).toBe(false);
  });
});

describe("reading a branch", () => {
  test.each([
    ["feat/ENG-123-login", "ENG-123"],
    ["ENG-7", "ENG-7"],
    ["diego/ab2-9_fix", null],
    ["fix/ENG-12/ENG-13", "ENG-12"],
    ["main", null],
    ["eng-12-lowercase", null],
  ])("%s holds %s by default", (branch, issue) =>
    expect(issueFromBranch(branch)).toBe(issue),
  );

  test("a pattern of the project's own, and its first group", () => {
    expect(issueFromBranch("gh-42-fix", "gh-\\d+")).toBe("gh-42");
    expect(issueFromBranch("issue/42-fix", "issue/(\\d+)")).toBeNull();
    expect(issueFromBranch("t/PAY_9.1-x", "t/([A-Z]+_\\d\\.\\d)")).toBe(
      "PAY_9.1",
    );
  });

  test("a match that isn't an issue key is none", () => {
    expect(issueFromBranch("feat/a b", "feat/.*")).toBeNull();
  });

  test("a pattern is a regular expression of at most 200 characters", () => {
    expect(issuePatternProblem(DEFAULT_ISSUE_PATTERN)).toBeNull();
    expect(issuePatternProblem("(")).toMatch(/isn't a regular expression/);
    expect(issuePatternProblem("")).toMatch(/1 to 200/);
    expect(issuePatternProblem("a".repeat(201))).toMatch(/1 to 200/);
    expect(issueFromBranch("ENG-1", "(")).toBeNull();
  });
});

function repository(branch: string) {
  const repo = mkdtempSync(join(tmpdir(), "nodrail-issue-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: repo });
  git("init", "-q", "-b", branch);
  return repo;
}

describe("issueKey: NODRAIL_ISSUE, then the brief, then the branch", () => {
  const repo = repository("feat/ENG-3-x");

  test("each wins over the ones after it", () => {
    expect(
      issueKey(repo, { NODRAIL_ISSUE: " ENG-1 " }, { brief: "ENG-2" }),
    ).toEqual({ issue: "ENG-1", source: "env" });
    expect(issueKey(repo, {}, { brief: "ENG-2" })).toEqual({
      issue: "ENG-2",
      source: "brief",
    });
    expect(issueKey(repo, {})).toEqual({ issue: "ENG-3", source: "branch" });
    expect(issueKey(repo, {}, { pattern: "x-\\d+" })).toBeNull();
  });

  test("one that isn't an issue key is passed over, never cut or fixed", () => {
    expect(namedIssue({ NODRAIL_ISSUE: "fix login" })).toEqual({
      invalid: true,
    });
    expect(namedIssue({})).toBeNull();
    expect(
      issueKey(repo, { NODRAIL_ISSUE: "fix login" }, { brief: "a b" }),
    ).toEqual({ issue: "ENG-3", source: "branch" });
  });

  test("outside git only a declared key", () => {
    const folder = mkdtempSync(join(tmpdir(), "nodrail-issue-none-"));
    expect(issueKey(folder, {})).toBeNull();
    expect(issueKey(folder, { NODRAIL_ISSUE: "OPS-9" })).toEqual({
      issue: "OPS-9",
      source: "env",
    });
  });
});

describe("pinning the issue in the ledger", () => {
  const pin = (
    events: RunEvent[],
    issue: string,
    source: "env" | "brief" | "branch",
  ) => pinIssue(events, { issue, source }, AT);

  test("the first key pins the run", () => {
    expect(pin([], "ENG-1", "branch")).toEqual({
      type: "run.issue",
      at: AT,
      issue: "ENG-1",
      source: "branch",
    });
    expect(pinIssue([], null, AT)).toBeNull();
  });

  test("a declared key replaces one read from the branch, once", () => {
    const branch = pin([], "ENG-1", "branch")!;
    const brief = pin([branch], "ENG-2", "brief")!;
    expect(brief).toMatchObject({ issue: "ENG-2", source: "brief" });
    expect(pinnedIssue([branch, brief])).toEqual({
      issue: "ENG-2",
      source: "brief",
    });
    // The same key again, or another branch, changes nothing.
    expect(pin([branch, brief], "ENG-2", "env")).toBeNull();
    expect(pin([branch, brief], "ENG-9", "branch")).toBeNull();
  });

  test("a declared key the same as the branch's stands as declared", () => {
    const branch = pin([], "ENG-1", "branch")!;
    const declared = pin([branch], "ENG-1", "brief")!;
    expect(declared).toMatchObject({ issue: "ENG-1", source: "brief" });
    expect(pinnedIssue([branch, declared])?.source).toBe("brief");
    // So a different declared key later is ignored, as for any declared one.
    expect(pin([branch, declared], "ENG-2", "brief")).toMatchObject({
      issue: "ENG-2",
      ignored: true,
    });
  });

  test("a different declared key later is kept once as ignored, never used", () => {
    const first = pin([], "ENG-1", "env")!;
    const later = pin([first], "ENG-2", "brief")!;
    expect(later).toEqual({
      type: "run.issue",
      at: AT,
      issue: "ENG-2",
      source: "brief",
      ignored: true,
    });
    expect(pinnedIssue([first, later])?.issue).toBe("ENG-1");
    expect(pin([first, later], "ENG-2", "brief")).toBeNull();
    expect(runEvent.parse(later)).toEqual(later);
  });

  test("the ledger takes only an issue key", () => {
    expect(
      runEvent.safeParse({
        type: "run.issue",
        at: AT,
        issue: "fix the bug",
        source: "brief",
      }).success,
    ).toBe(false);
  });
});

const RULES = `- required_engine_version: 4
- contracts:
    shapes:
      work-brief:
        properties:
          issue: { type: string, max: 80 }
    agents:
      dev: { brief: work-brief }
- rule: Start agents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
- rule: Look around
  command: ls
  effect: allow
`;

describe("through the hook", { timeout: 60_000 }, () => {
  const saved = process.env.NODRAIL_ISSUE;
  afterEach(() => {
    if (saved === undefined) delete process.env.NODRAIL_ISSUE;
    else process.env.NODRAIL_ISSUE = saved;
  });

  function scratch(branch: string, { trackIssues = true, rules = RULES } = {}) {
    const repo = repository(branch);
    const file = join(repo, "rules.yaml");
    writeFileSync(file, rules);
    const runSettings = join(repo, "run-settings.json");
    if (trackIssues)
      writeFileSync(
        runSettings,
        JSON.stringify({ issue_pattern: DEFAULT_ISSUE_PATTERN }),
      );
    const run = `${basename(repo)}/${branch}`;
    const ledger = join(repo, ".git", "nodrail", "runs");
    const send = (event: object, args: string[] = []) =>
      cli(
        [
          "hook",
          file,
          ...(trackIssues && !args.includes("--runs")
            ? ["--runs", runSettings]
            : []),
          ...args,
        ],
        JSON.stringify({ session_id: "s-1", cwd: repo, ...event }),
      );
    const ls = () =>
      send({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "ls" },
      });
    const dispatch = (issue: string) =>
      send({
        hook_event_name: "PreToolUse",
        tool_name: "Agent",
        tool_input: {
          subagent_type: "dev",
          description: "work",
          prompt: `Fix it.\n\n\`\`\`nodrail-brief\nissue: ${issue}\n\`\`\`\n`,
        },
      });
    const issues = () =>
      readRun(ledger, run).filter((event) => event.type === "run.issue");
    return { repo, run, ledger, send, ls, dispatch, issues };
  }

  test("an issue field in a brief has no special effect by default", async () => {
    const s = scratch("feat/ENG-1", { trackIssues: false });
    for (const value of ["B", '"1234"', "ENG-2"])
      expect((await s.dispatch(value)).stderr).toBe("");
    expect(s.issues()).toEqual([]);
    const numeric = scratch("feat/ENG-1", {
      trackIssues: false,
      rules: RULES.replace(
        "issue: { type: string, max: 80 }",
        "issue: { type: integer, min: 1 }",
      ),
    });
    const result = await numeric.dispatch("1234");
    expect(result).toMatchObject({ stdout: "", stderr: "" });
    expect(numeric.issues()).toEqual([]);
  });

  test("legacy issue tracking never promotes a classified brief field", async () => {
    const rules = RULES.replace(
      "issue: { type: string",
      "issue: { classification: pii, type: string",
    );
    expect(rules).not.toBe(RULES);
    const s = scratch("feat/work", { rules });
    expect((await s.dispatch("ENG-2")).stderr).toBe("");
    expect(s.issues()).toEqual([]);
  });

  test("the branch pins the run, the first brief replaces it, a later one is ignored", async () => {
    const s = scratch("feat/ENG-1-login");
    await s.ls();
    await s.ls();
    expect(s.issues()).toMatchObject([{ issue: "ENG-1", source: "branch" }]);
    expect((await s.dispatch("ENG-2")).stderr).toBe("");
    const later = await s.dispatch("ENG-3");
    expect(later.stdout).toBe("");
    expect(later.stderr).toContain(
      "this run works on issue ENG-2, so the brief's issue ENG-3 is ignored",
    );
    await s.dispatch("ENG-3");
    expect(s.issues()).toMatchObject([
      { issue: "ENG-1", source: "branch" },
      { issue: "ENG-2", source: "brief" },
      { issue: "ENG-3", source: "brief", ignored: true },
    ]);
    expect(pinnedIssue(readRun(s.ledger, s.run))?.issue).toBe("ENG-2");
    expect(currentIssue(s.repo, s.run, {})).toEqual({
      issue: "ENG-2",
      source: "brief",
    });
    const lines: string[] = [];
    const out = { log: (text: string) => lines.push(text), error: () => {} };
    runsCommand(["show", s.run], out, { NODRAIL_LEDGER: s.ledger });
    expect(lines.join("\n")).toContain(
      "run works on issue ENG-2 (from the brief)",
    );
    expect(lines.join("\n")).toContain(
      "issue ENG-3 from the brief ignored: the run works on another",
    );
    lines.length = 0;
    runsCommand(["list"], out, { NODRAIL_LEDGER: s.ledger });
    expect(lines.join("\n")).toContain(`${s.run}  issue ENG-2, 0 steps`);
  });

  test("NODRAIL_ISSUE wins over the brief and the branch", async () => {
    process.env.NODRAIL_ISSUE = "OPS-4";
    const s = scratch("feat/ENG-1-login");
    await s.dispatch("ENG-2");
    expect(s.issues()).toMatchObject([
      { issue: "OPS-4", source: "env" },
      { issue: "ENG-2", source: "brief", ignored: true },
    ]);
  });

  test("a NODRAIL_ISSUE that isn't an issue key is ignored, with a warning once per run", async () => {
    process.env.NODRAIL_ISSUE = "fix the login bug";
    const s = scratch("feat/ENG-1-login");
    const answer = await s.ls();
    expect(answer.stdout).toBe("");
    expect(answer.stderr).toContain("NODRAIL_ISSUE isn't an issue key");
    expect((await s.ls()).stderr).not.toContain("isn't an issue key");
    expect(s.issues()).toMatchObject([{ issue: "ENG-1", source: "branch" }]);
  });

  test("a branch that names no issue is read once per run", async () => {
    const s = scratch("feat/no-issue");
    await s.ls();
    expect(existsSync(`${runFile(s.ledger, s.run)}.no-branch-issue`)).toBe(
      true,
    );
    // Asked again, the run still has none, and NODRAIL_ISSUE still counts.
    await s.ls();
    expect(s.issues()).toEqual([]);
    process.env.NODRAIL_ISSUE = "OPS-1";
    await s.ls();
    expect(s.issues()).toMatchObject([{ issue: "OPS-1", source: "env" }]);
  });

  test("runs.issues: false, from --runs: no issue at all", async () => {
    process.env.NODRAIL_ISSUE = "OPS-4";
    const s = scratch("feat/ENG-1-login");
    const settings = join(s.repo, "runs.json");
    writeFileSync(settings, JSON.stringify({ issues: false }));
    await s.send(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Agent",
        tool_input: {
          subagent_type: "dev",
          description: "work",
          prompt: "Fix it.\n\n```nodrail-brief\nissue: ENG-2\n```\n",
        },
      },
      ["--runs", settings],
    );
    expect(s.issues()).toEqual([]);
    expect(
      currentIssue(s.repo, s.run, process.env, { issuesOff: true }),
    ).toBeNull();
  });

  test("a brief's issue that isn't an issue key is ignored, with a warning", async () => {
    const s = scratch("feat/no-issue");
    const answer = await s.dispatch("fix the login bug");
    expect(answer.stdout).toBe("");
    expect(answer.stderr).toContain("the brief's issue isn't an issue key");
    expect(s.issues()).toEqual([]);
  });

  test("the project's pattern, from --runs", async () => {
    const s = scratch("gh-77-fix");
    const settings = join(s.repo, "runs.json");
    writeFileSync(settings, JSON.stringify({ issue_pattern: "gh-\\d+" }));
    await s.send(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "ls" },
      },
      ["--runs", settings],
    );
    expect(s.issues()).toMatchObject([{ issue: "gh-77", source: "branch" }]);
    writeFileSync(settings, JSON.stringify({ issue_pattern: "(" }));
    const broken = await s.send(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "ls" },
      },
      ["--runs", settings],
    );
    // Like any setup file the hook can't read: the call is blocked.
    expect(broken.code).toBe(2);
    expect(broken.stderr).toContain("can't read the run settings");
  });
});

describe("what leaves the machine", { timeout: 60_000 }, () => {
  const issue = (key: string, source: "env" | "brief" | "branch") => ({
    issue: key,
    source,
  });

  test("a declared key, or one the project's own pattern read; never one the default pattern read", () => {
    expect(sharedIssue(issue("ENG-1", "env"), {})).toBe("ENG-1");
    expect(sharedIssue(issue("ENG-1", "brief"), {})).toBe("ENG-1");
    expect(sharedIssue(issue("ENG-1", "branch"), {})).toBeNull();
    expect(
      sharedIssue(issue("gh-1", "branch"), { issuePattern: "gh-\\d+" }),
    ).toBe("gh-1");
    expect(sharedIssue(issue("ENG-1", "env"), { issuesOff: true })).toBeNull();
    expect(sharedIssue(null, {})).toBeNull();
  });

  test("through the hook: run events carry a branch key only with the project's pattern", async () => {
    const repo = repository("feat/ENG-5-x");
    const compiled = compilePolicies([{ name: "rules.yaml", text: RULES }]);
    if (!compiled.ok) throw new Error("the test's rules don't compile");
    const told = (
      issuePattern: string | null,
      session: string,
      document = compiled.document,
    ) => {
      const issues: unknown[] = [];
      runHook(
        JSON.stringify({
          session_id: session,
          cwd: repo,
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "ls" },
          tool_use_id: `t-${session}`,
        }),
        {
          document,
          now: new Date(),
          unmatched: "deny",
          issuePattern,
          report: (_run, _event, _step, issue) => issues.push(issue),
        },
        { NODRAIL_RUN: `run-${session}` },
      );
      return issues;
    };
    expect(told(null, "a")).toEqual([null]);
    expect(told("[A-Z]+-\\d+", "b")).toEqual([
      { issue: "ENG-5", shared: true },
    ]);
    const legacy = compilePolicies([
      {
        name: "rules.yaml",
        text: `${RULES.replace("version: 4", "version: 6")}
- run_limit: Existing session coordination
  across: issue
  max_active_runs: 1
`,
      },
    ]);
    if (!legacy.ok) throw new Error(JSON.stringify(legacy.issues));
    expect(told(null, "legacy", legacy.document)).toEqual([
      { issue: "ENG-5", shared: false },
    ]);
  });

  test("reports carry a default-pattern key never; a connected control plane always", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nodrail-issue-report-"));
    const telemetry = join(dir, "telemetry.json");
    writeFileSync(
      telemetry,
      JSON.stringify({
        project: "p",
        traces: {
          endpoint: "http://127.0.0.1:9/v1/traces",
          protocol: "otlp-http/json",
          headers: {},
        },
      }),
    );
    const spans: unknown[] = [];
    const steps: unknown[] = [];
    const { report } = reporterOf(
      {
        values: { telemetry },
        document: { version: 1, rules: [] },
        now: new Date(),
        paths: [],
      },
      {
        readStdin: async () => "",
        write: () => {},
        writeError: () => {},
        home: dir,
      },
      {
        destination: null as never,
        observe: () => {},
        outcome: () => {},
        step: (_run, _event, _details, issue) => steps.push(issue),
        remember: () => () => {},
        cancel: () => {},
      },
      { settings: null },
    );
    const event = {
      type: "step.started" as const,
      step: "s",
      agent: "qa",
      at: new Date().toISOString(),
    };
    report!("r", event, undefined, { issue: "ENG-5", shared: false });
    report!("r", event, undefined, { issue: "ENG-6", shared: true });
    for (const line of readFileSync(
      join(spoolFolder(dir, telemetry), "spool.jsonl"),
      "utf8",
    )
      .split("\n")
      .filter(Boolean))
      spans.push(
        (JSON.parse(line) as { attributes: Record<string, string> }).attributes[
          "nodrail.issue"
        ],
      );
    expect(spans).toEqual([undefined, "ENG-6"]);
    expect(steps).toEqual(["ENG-5", "ENG-6"]);
  });
});

describe("what a run remembers of its branch", () => {
  const now = new Date("2026-12-01T10:00:00Z");
  function place(branch: string | null) {
    const repo = repository(branch ?? "main");
    if (branch === null) {
      const git = (...args: string[]) => spawnSync("git", args, { cwd: repo });
      git(
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "x",
      );
      git("checkout", "-q", "--detach");
    }
    const directory = mkdtempSync(join(tmpdir(), "nodrail-issue-ledger-"));
    return { directory, run: "r", cwd: repo, env: {} };
  }
  const mark = (p: { directory: string; run: string }) =>
    `${runFile(p.directory, p.run)}.no-branch-issue`;
  /** The run's file, as a recorded call leaves it. */
  const started = (p: { directory: string; run: string }) =>
    writeFileSync(runFile(p.directory, p.run), "");

  test("no branch at all (a detached HEAD) marks nothing: a branch may name one later", () => {
    const p = place(null);
    expect(issueBeforeCall(p, [], { now }).events).toEqual([]);
    expect(existsSync(mark(p))).toBe(false);
  });

  test("a branch that names none is marked with its pattern; another pattern reads it again", () => {
    const p = place("feat/gh-12-x");
    expect(issueBeforeCall(p, [], { now }).events).toEqual([]);
    expect(existsSync(mark(p))).toBe(true);
    started(p);
    expect(issueBeforeCall(p, [], { now }).events).toEqual([]);
    expect(
      currentIssue(p.cwd, p.run, { NODRAIL_LEDGER: p.directory }),
    ).toBeNull();
    // The project's pattern changed: the mark doesn't hold for it.
    const read = issueBeforeCall(p, [], { now, issuePattern: "gh-\\d+" });
    expect(read.events).toMatchObject([{ issue: "gh-12", source: "branch" }]);
  });

  test("a mark doesn't outlive its run's file: a new run with the same key starts clean", () => {
    const p = place("feat/no-issue");
    issueBeforeCall(p, [], { now });
    started(p);
    expect(existsSync(mark(p))).toBe(true);
    rmSync(runFile(p.directory, p.run));
    // Asked again with no run file: the mark is gone, the branch read again.
    issueBeforeCall(p, [], { now });
    expect(existsSync(mark(p))).toBe(true);
    rmSync(runFile(p.directory, p.run), { force: true });
    expect(
      currentIssue(p.cwd, p.run, { NODRAIL_LEDGER: p.directory }),
    ).toBeNull();
    expect(existsSync(mark(p))).toBe(false);
  });

  test("a NODRAIL_ISSUE warning is said again in a new run with the same key", () => {
    const p = { ...place("feat/no-issue"), env: { NODRAIL_ISSUE: "not one" } };
    expect(issueBeforeCall(p, [], { now }).notes).toContain(
      "isn't an issue key",
    );
    started(p);
    expect(issueBeforeCall(p, [], { now }).notes).toBe("");
    rmSync(runFile(p.directory, p.run));
    expect(issueBeforeCall(p, [], { now }).notes).toContain(
      "isn't an issue key",
    );
  });
});
