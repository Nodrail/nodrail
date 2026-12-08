// `nodrail job run`: a declared job run on this machine. Only from the
// locked setup and where the host enforces the policy; the brief on the
// host's stdin; the run named and its keys set, so a full run limit refuses
// it; retries and outcomes in the run's ledger; and the launcher's timeout
// ending the whole process tree. The host is a fake on PATH, never a real
// Claude Code or Codex.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  ledgerDirectory,
  listLeases,
  nodrailDirectory,
  readRun,
  record,
  stopInLedger,
} from "@nodrail/sdk/ledger";
import { admitLeases } from "../../sdk/src/lease-store.ts";
import { parse, parseAllDocuments } from "yaml";
import { parse as tomlParse } from "smol-toml";
import { keysField, queriesField } from "@nodrail/sdk";
import { compilePolicies, jobsField } from "@nodrail/sdk/yaml";
import { runRef } from "@nodrail/sdk/command-line";
import { lifecycleItem } from "@nodrail/sdk/ledger";
import { jobClock, OUTCOME_EXIT } from "../src/commands/job.ts";
import { starter, withoutToken } from "../src/jobs/runner.ts";
import {
  codexReadOnly,
  endTree,
  hostCommand,
  launch,
  quietPipe,
} from "../src/jobs/launch.ts";
import { HELP } from "../src/cli.ts";
import {
  fileOf,
  locked,
  planFor,
  project,
  RESOURCES,
  tools,
  windows,
} from "./support/setup-project.ts";

const GIT_TESTS = 60_000;

const JOBS = `keys:
  issue:
    from: [env:NODRAIL_ISSUE]
    pattern: "[A-Z]+-\\\\d+"
jobs:
  fix:
    on: [{ manual: {} }]
    runs_on: local
    agent: lead
    host: claude-code
    brief:
      template: "Fix {{ event.issue.key }}: {{ event.issue.title }} ({{ job.trigger }})"
      fields: { issue: "{{ event.issue.key }}" }
    timeout_minutes: 5
    retry: { max: 1, on: [failed] }
  once:
    on: [{ manual: {} }]
    runs_on: local
    team: release
    host: claude-code
    brief: { template: "Tidy up" }
  ci:
    on: [{ github: { issues: [labeled], if: { label.name: agent } } }]
    runs_on: github-actions
    team: release
    host: claude-code
    brief: { template: "x" }
  nightly:
    on: [{ schedule: { cron: "0 3 * * *" } }, { manual: {} }]
    runs_on: github-actions
    team: release
    host: claude-code
    secrets: [NIGHTLY_TOKEN]
    brief: { template: "x" }
`;

/** The job's key, pinned in its run before the host starts. */
const PINNED = {
  type: "run.key",
  at: undefined,
  invocation: undefined,
  name: "issue",
  value: "ENG-7",
  source: "env:NODRAIL_ISSUE",
};

const POLICY = `- required_engine_version: 6
- rule: Read anything
  tool: files
  operation: file.read
  resource: { kind: file, match: any }
  effect: allow
- run_limit: One session per issue
  id: solo
  max_active_runs: 1
  per: key.issue
`;

/** A rules file's policy document. */
function compiled(text: string) {
  const result = compilePolicies([{ name: "a.yaml", text }]);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.document;
}

/**
 * A `claude` that answers --version, and with -p logs what it was given
 * (its arguments, its stdin, the run and key it sees) and exits with the
 * next of FAKE_HOST_EXITS.
 */
function fakeHost(bin: string) {
  const script = join(bin, "claude-host.cjs");
  writeFileSync(
    script,
    `const fs = require("node:fs");
if (process.argv[2] === "--version") { console.log("2.1.327 (Claude Code)"); process.exit(0); }
const log = process.env.FAKE_HOST_LOG;
fs.appendFileSync(log, JSON.stringify({
  argv: process.argv.slice(2),
  brief: fs.readFileSync(0, "utf8"),
  run: process.env.NODRAIL_RUN,
  issue: process.env.NODRAIL_ISSUE ?? null,
  job: process.env.NODRAIL_JOB ?? null,
}) + "\\n");
// What a host might change while it runs: a file, as path=text.
if (process.env.FAKE_HOST_WRITE) {
  const [file, ...text] = process.env.FAKE_HOST_WRITE.split("=");
  fs.writeFileSync(file, text.join("="));
}
const exits = (process.env.FAKE_HOST_EXITS || "0").split(",");
const calls = fs.readFileSync(log, "utf8").trim().split("\\n").length;
console.log("host working");
const code = Number(exits[Math.min(calls, exits.length) - 1]);
const sleep = Number(process.env.FAKE_HOST_SLEEP_MS || 0);
if (sleep) setTimeout(() => process.exit(code), sleep);
else process.exit(code);
`,
  );
  const file = join(bin, windows ? "claude.cmd" : "claude");
  writeFileSync(
    file,
    windows
      ? `@"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
  );
  chmodSync(file, 0o755);
}

/** A git project with jobs, locked, the fake host on PATH; applied unless not. */
async function jobProject({
  applied = true,
  jobs = JOBS,
  files = {} as Record<string, string>,
} = {}) {
  const bin = tools();
  fakeHost(bin);
  const p = await locked(
    {
      ...RESOURCES,
      "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}${jobs}`,
      "policies/base.yaml": POLICY,
      "event.json": JSON.stringify({
        issue: { key: "ENG-7", title: "Login {{ fails }}" },
      }),
      ...files,
    },
    bin,
  );
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: p.cwd });
  if (applied) expect((await p.run("apply", "--yes")).code).toBe(0);
  const log = join(p.cwd, "..", `host-${Date.now()}-${Math.random()}.log`);
  p.env.FAKE_HOST_LOG = log;
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                argv: string[];
                brief: string;
                run: string;
                issue: string | null;
                job: string | null;
              },
          )
      : [];
  const events = (run: string) =>
    // When each was recorded is the clock's: left out, as toEqual leaves undefined.
    // Which invocation is random: each is checked as 8 hex digits, then left out.
    readRun(ledgerDirectory(p.cwd, p.env), run).map((event) => {
      if ("invocation" in event)
        expect(event.invocation).toMatch(/^[0-9a-f]{8}$/);
      if (event.type === "run.started") {
        expect(event.token).toMatch(/^[0-9a-f]{64}$/);
        expect(Date.parse(event.deadline!)).toBeGreaterThan(Date.now());
        return {
          ...event,
          at: undefined,
          invocation: undefined,
          token: undefined,
          deadline: undefined,
        };
      }
      return { ...event, at: undefined, invocation: undefined };
    });
  return { ...p, calls, events };
}

describe("nodrail job run", { timeout: GIT_TESTS }, () => {
  test("--dry-run shows the brief, the run, its env and the command, and starts nothing", async () => {
    const p = await jobProject({ applied: false });
    const dry = await p.run(
      "job",
      "run",
      "fix",
      "--event",
      "event.json",
      "--dry-run",
      "--json",
    );
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.out)).toEqual({
      job: "fix",
      run: "job:fix:ENG-7",
      trigger: "manual",
      runs_on: "local",
      host: "claude-code",
      command: ["claude", "-p", "--permission-mode", "dontAsk"],
      env: {
        NODRAIL_ISSUE: "ENG-7",
        NODRAIL_RUN: "job:fix:ENG-7",
        NODRAIL_JOB: "fix",
        // Never shown: it is new for each run, and its session's alone.
        NODRAIL_JOB_TOKEN: "<random, per invocation>",
      },
      secrets: [],
      inputs: [],
      brief: "Fix ENG-7: Login {{ fails }} (manual)",
    });
    expect(p.calls()).toEqual([]);
    expect(p.events("job:fix:ENG-7")).toEqual([]);
  });

  test("runs the host headless with the brief on stdin, as the job's run and key", async () => {
    const p = await jobProject();
    const ran = await p.run("job", "run", "fix", "--event", "event.json");
    expect(ran.code).toBe(0);
    expect(ran.out).toContain("host working");
    expect(ran.err).toBe("");
    expect(p.calls()).toEqual([
      {
        argv: ["-p", "--permission-mode", "dontAsk"],
        brief: "Fix ENG-7: Login {{ fails }} (manual)",
        run: "job:fix:ENG-7",
        issue: "ENG-7",
        job: "fix",
      },
    ]);
    expect(p.events("job:fix:ENG-7")).toEqual([
      // Pinned before the host starts: the run shows its key with no call made.
      PINNED,
      { type: "run.started", job: "fix", trigger: "manual", attempt: 1 },
      {
        type: "run.finished",
        job: "fix",
        attempt: 1,
        outcome: "succeeded",
        exit_code: 0,
      },
    ]);
    // The step query shows each step with the attempt it ran in, and how
    // that attempt ended; never another invocation's.
    const ledger = ledgerDirectory(p.cwd, p.env);
    const at = new Date().toISOString();
    const lifecycle = { at, job: "fix", attempt: 1 };
    for (const event of [
      {
        type: "run.started",
        ...lifecycle,
        trigger: "manual",
        invocation: "aaaa0001",
      },
      { type: "step.started", step: "s1", agent: "lead", at },
      {
        type: "run.finished",
        ...lifecycle,
        invocation: "bbbb0002",
        outcome: "refused",
        exit_code: null,
      },
      {
        type: "step.finished",
        step: "s1",
        agent: "lead",
        at,
        verdict: null,
        findings: [],
        usage: {},
      },
      {
        type: "run.finished",
        ...lifecycle,
        invocation: "aaaa0001",
        outcome: "succeeded",
        exit_code: 0,
      },
    ] as Parameters<typeof record>[2][])
      record(ledger, "job:fix:ENG-9", event);
    const query = await p.run("runs", "query", "--list", "5");
    expect(query.out).toContain(
      "lead  no verdict  job:fix:ENG-9 · s1 · job fix succeeded",
    );
  });

  test("a job's changes go into its attempt's start, for its hook to read", async () => {
    const p = await jobProject({
      jobs: JOBS.replace(
        "    timeout_minutes: 5\n",
        "    changes: [skills/release-notes/SKILL.md]\n    timeout_minutes: 5\n",
      ),
    });
    expect(
      (await p.run("job", "run", "fix", "--event", "event.json")).code,
    ).toBe(0);
    expect(
      p.events("job:fix:ENG-7").filter((e) => e.type === "run.started"),
    ).toEqual([
      {
        type: "run.started",
        job: "fix",
        trigger: "manual",
        attempt: 1,
        changes: ["skills/release-notes/SKILL.md"],
        // The protected files as it started, which they must still match.
        guarded: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      },
    ]);
  });

  test("an attempt whose protected files changed while it ran ends failed, and says so", async () => {
    const changing = () =>
      jobProject({
        jobs: JOBS.replace(
          "    timeout_minutes: 5\n",
          "    changes: [skills/release-notes/SKILL.md]\n    timeout_minutes: 5\n",
        ),
      });
    // The listed Skill may change: that is the job's work.
    const working = await changing();
    working.env.FAKE_HOST_WRITE = "skills/release-notes/SKILL.md=Better steps.";
    expect(
      (await working.run("job", "run", "fix", "--event", "event.json")).code,
    ).toBe(0);
    // Another protected file changing is the guard got around.
    const p = await changing();
    p.env.FAKE_HOST_WRITE = "resources/lead.md=Someone else.";
    const tampered = await p.run("job", "run", "fix", "--event", "event.json");
    expect(tampered.code).toBe(OUTCOME_EXIT.failed);
    expect(tampered.err).toContain("a protected file changed while it ran");
    const ends = p
      .events("job:fix:ENG-7")
      .filter((e) => e.type === "run.finished");
    // Never tried again, though the job retries a failure: a retry would
    // start from the changed setup.
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ outcome: "failed", exit_code: 0 });
  });

  test("in a project that declares checks, the host gets them as its checks MCP server", async () => {
    const checks = `shapes:
  test-run:
    properties:
      health: { values: [green, red] }
evidence:
  unit-tests:
    shape: test-run
    producers: [{ class: runtime-observed }]
    subject: revision
checks:
  unit-tests:
    command: [npm, test]
    record:
      health: { from: exit_code, map: { "0": green, "*": red } }
`;
    // Some agent may call it: a rule allows `tool: checks`.
    const allows = `${POLICY}- rule: Run the declared checks
  tool: checks
  operation: nodrail_run_check
  resource: { kind: mcp_tool, match: any }
  effect: allow
`;
    const p = await jobProject({
      jobs: `${checks}${JOBS}`,
      files: { "policies/base.yaml": allows },
    });
    const dry = await p.run(
      "job",
      "run",
      "fix",
      "--event",
      "event.json",
      "--dry-run",
      "--json",
    );
    expect(dry.code, dry.err).toBe(0);
    const { command } = JSON.parse(dry.out) as { command: string[] };
    expect(command.slice(0, 4)).toEqual([
      "claude",
      "-p",
      "--permission-mode",
      "dontAsk",
    ]);
    // One word, so the flag's list of values takes nothing after it.
    expect(command).toHaveLength(5);
    expect(command[4]).toMatch(/^--mcp-config=\{/);
    // This nodrail, as the hook runs it: here, from PATH.
    expect(JSON.parse(command[4]!.slice("--mcp-config=".length))).toEqual({
      mcpServers: {
        checks: {
          type: "stdio",
          command: "nodrail",
          args: ["mcp", "--allow-checks"],
        },
      },
    });
    expect(
      (await p.run("job", "run", "fix", "--event", "event.json")).code,
    ).toBe(0);
    expect(p.calls()[0]!.argv).toEqual(command.slice(1));
    // Checks no rule lets any agent run: no server to give.
    const unused = await jobProject({ jobs: `${checks}${JOBS}` });
    const idle = await unused.run(
      "job",
      "run",
      "fix",
      "--event",
      "event.json",
      "--dry-run",
      "--json",
    );
    expect((JSON.parse(idle.out) as { command: string[] }).command).toEqual([
      "claude",
      "-p",
      "--permission-mode",
      "dontAsk",
    ]);
    // Without checks, none.
    const plain = await jobProject();
    const bare = await plain.run(
      "job",
      "run",
      "fix",
      "--event",
      "event.json",
      "--dry-run",
      "--json",
    );
    expect((JSON.parse(bare.out) as { command: string[] }).command).toEqual([
      "claude",
      "-p",
      "--permission-mode",
      "dontAsk",
    ]);
  });

  test("a job without fields is its own run each time", async () => {
    const p = await jobProject();
    expect((await p.run("job", "run", "once")).code).toBe(0);
    expect((await p.run("job", "run", "once")).code).toBe(0);
    const [first, second] = p.calls();
    expect(first!.run).toMatch(/^job:once:[0-9a-f-]{36}$/);
    expect(second!.run).not.toBe(first!.run);
    expect(first!.issue).toBeNull();
  });

  test("a failed attempt is retried as declared, and the last outcome is the run's", async () => {
    const p = await jobProject();
    p.env.FAKE_HOST_EXITS = "3,0";
    const retried = await p.run("job", "run", "fix", "--event", "event.json");
    expect(retried.code).toBe(0);
    expect(retried.out).toContain(
      "Job fix failed (attempt 1 of 2): the host exited with 3. Trying again.",
    );
    expect(p.calls()).toHaveLength(2);
    expect(
      p
        .events("job:fix:ENG-7")
        .map((event) =>
          event.type === "run.finished"
            ? `${event.attempt} ${event.outcome} ${event.exit_code}`
            : event.type,
        ),
    ).toEqual([
      "run.key",
      "run.started",
      "1 failed 3",
      "run.started",
      "2 succeeded 0",
    ]);
  });

  test("a job that fails every attempt exits 1, with its outcome in --json", async () => {
    const p = await jobProject();
    p.env.FAKE_HOST_EXITS = "3";
    const failed = await p.run(
      "job",
      "run",
      "fix",
      "--event",
      "event.json",
      "--json",
    );
    expect(failed.code).toBe(1);
    // The host's output stays off stdout, which is the machine's.
    expect(failed.err).toContain("host working");
    expect(JSON.parse(failed.out)).toEqual({
      job: "fix",
      run: "job:fix:ENG-7",
      outcome: "failed",
      attempts: 2,
      exit_code: 3,
      why: "the host exited with 3",
    });
    expect(failed.err).toContain(
      "nodrail: Job fix failed (run job:fix:ENG-7): the host exited with 3",
    );
  });

  test("a key another session holds at its run limit refuses the job, which never starts", async () => {
    const p = await jobProject();
    const now = new Date();
    admitLeases(nodrailDirectory(p.cwd, p.env), {
      session: "another-session",
      run: "acme/app/feat-x",
      now,
      claims: [
        { limit: { id: "solo", max: 1, count: "sessions" }, value: "ENG-7" },
      ],
      counted: ["solo"],
    });
    const refused = await p.run("job", "run", "fix", "--event", "event.json");
    expect(refused.code).toBe(3);
    expect(refused.err).toContain(
      "nodrail: Job fix refused (run job:fix:ENG-7): ",
    );
    // Said as the hook says it.
    expect(refused.err).toContain("solo");
    expect(refused.err).toContain("acme/app/feat-x");
    expect(p.calls()).toEqual([]);
    expect(p.events("job:fix:ENG-7")).toEqual([
      PINNED,
      {
        type: "run.finished",
        job: "fix",
        attempt: 1,
        outcome: "refused",
        exit_code: null,
      },
    ]);
    // Another value is free.
    writeFileSync(
      join(p.cwd, "other.json"),
      JSON.stringify({ issue: { key: "ENG-8", title: "x" } }),
    );
    expect(
      (await p.run("job", "run", "fix", "--event", "other.json")).code,
    ).toBe(0);
  });

  test("a stopped run isn't started", async () => {
    const p = await jobProject();
    stopInLedger(ledgerDirectory(p.cwd, p.env), "job:fix:ENG-7", {
      reason: "wrong approach",
      at: new Date(),
    });
    const stopped = await p.run("job", "run", "fix", "--event", "event.json");
    expect(stopped.code).toBe(1);
    expect(stopped.err).toContain(
      "Job fix stopped (run job:fix:ENG-7): the run is stopped (person): wrong approach.",
    );
    expect(p.calls()).toEqual([]);
  });

  test("where the host doesn't enforce the locked policy, nothing starts", async () => {
    const p = await jobProject({ applied: false });
    const inactive = await p.run("job", "run", "fix", "--event", "event.json");
    expect(inactive.code).toBe(4);
    expect(inactive.err).toContain(
      "nodrail: Job fix not started (run job:fix:ENG-7): The policy isn't enforced here yet (inactive)",
    );
    expect(p.calls()).toEqual([]);
    expect(p.events("job:fix:ENG-7")).toEqual([
      {
        type: "run.finished",
        job: "fix",
        attempt: 1,
        outcome: "not_started",
        exit_code: null,
      },
    ]);
  });

  test.each([
    [
      ["job", "run", "nope"],
      "nodrail.yaml declares no job nope; it declares fix, once, ci, nightly.",
      4,
    ],
    [
      ["job", "run", "ci"],
      "Job ci wasn't started: Job ci runs on GitHub Actions, in .github/workflows/nodrail-job-ci.yml: start it there, or see it here with --dry-run.",
      4,
    ],
    [
      ["job", "run", "nightly"],
      "Job nightly runs on GitHub Actions, in .github/workflows/nodrail-job-nightly.yml: start it there (gh workflow run nodrail-job-nightly.yml), or see it here with --dry-run.",
      4,
    ],
    [
      [
        "job",
        "run",
        "fix",
        "--event",
        "event.json",
        "--github-event",
        "issues",
      ],
      "--github-event is for a runs_on: github-actions job's workflow; job fix runs on local.",
      4,
    ],
    [
      ["job", "run", "fix"],
      "Job fix wasn't started: its brief can't be filled: {{ event.issue.key }} names nothing in the event.",
      4,
    ],
    [
      ["job", "run", "fix", "--event", "missing.json"],
      "Job fix wasn't started: The event missing.json can't be read",
      4,
    ],
  ])("refuses %j before anything starts", async (argv, message, code) => {
    const p = await jobProject();
    const refused = await p.run(...argv);
    expect(refused.code).toBe(code);
    expect(refused.err).toContain(message);
    expect(p.calls()).toEqual([]);
  });

  test("a secret the job names must be set, and is never shown", async () => {
    const p = await jobProject({
      jobs: JOBS.replace(
        '    brief: { template: "Tidy up" }',
        '    brief: { template: "Tidy up" }\n    secrets: [TIDY_TOKEN]',
      ),
    });
    const missing = await p.run("job", "run", "once");
    expect(missing.code).toBe(4);
    expect(missing.err).toMatch(
      /Job once not started \(run job:once:[0-9a-f-]{36}\): it needs TIDY_TOKEN, which isn't set here\./,
    );
    p.env.TIDY_TOKEN = "s3cret-value";
    const dry = await p.run("job", "run", "once", "--dry-run");
    expect(dry.out).toContain("secrets passed by name: TIDY_TOKEN");
    expect(dry.out).not.toContain("s3cret-value");
  });

  test("usage, and the help names it", async () => {
    const p = await jobProject({ applied: false });
    for (const argv of [
      ["job"],
      ["job", "start", "fix"],
      ["job", "run"],
      ["job", "run", "a", "b"],
    ]) {
      const used = await p.run(...argv);
      expect(used.code, argv.join(" ")).toBe(2);
      expect(used.err).toContain(
        "Usage: nodrail job run <name> [--event <file.json>] [--github-event <name>] [--dry-run]",
      );
    }
    expect((await p.run("job", "run", "Fix")).err).toContain(
      "\"Fix\" isn't a job's name.",
    );
    expect(HELP).toContain("job run <name>");
  });

  test("past its timeout the host is ended: timed out, exit 124", async () => {
    const p = await jobProject({
      jobs: JOBS.replace(
        "    timeout_minutes: 5\n    retry: { max: 1, on: [failed] }",
        "    timeout_minutes: 1",
      ),
    });
    p.env.FAKE_HOST_SLEEP_MS = "60000";
    jobClock.minuteMs = 1500;
    try {
      const started = Date.now();
      const ran = await p.run("job", "run", "fix", "--event", "event.json");
      expect(ran.code).toBe(124);
      expect(ran.err).toContain(
        "Job fix timed out (run job:fix:ENG-7): it ran past 1 min and was ended",
      );
      expect(Date.now() - started).toBeLessThan(20_000);
    } finally {
      jobClock.minuteMs = 60_000;
    }
    expect(p.events("job:fix:ENG-7").at(-1)).toEqual({
      type: "run.finished",
      job: "fix",
      attempt: 1,
      outcome: "timed_out",
      exit_code: null,
    });
  });

  test("a stop while the host runs ends the attempt stopped, and it isn't retried", async () => {
    const p = await jobProject();
    p.env.FAKE_HOST_SLEEP_MS = "2500";
    p.env.FAKE_HOST_EXITS = "3";
    const running = p.run("job", "run", "fix", "--event", "event.json");
    const ledger = ledgerDirectory(p.cwd, p.env);
    const started = Date.now();
    while (!p.events("job:fix:ENG-7").some((e) => e.type === "run.started")) {
      expect(Date.now() - started).toBeLessThan(15_000);
      await new Promise((done) => setTimeout(done, 50));
    }
    stopInLedger(ledger, "job:fix:ENG-7", {
      reason: "wrong approach",
      at: new Date(),
    });
    const stopped = await running;
    expect(stopped.code).toBe(1);
    expect(stopped.err).toContain(
      "Job fix stopped (run job:fix:ENG-7): the run was stopped while it ran",
    );
    // Its retry on failed doesn't apply: a stopped run is never retried.
    expect(p.calls()).toHaveLength(1);
  });

  test("a host that isn't on PATH isn't started, exit 4, and isn't retried", async () => {
    const p = await jobProject();
    // Enforced as applied, then the host goes missing from PATH.
    p.env.PATH = mkdtempSync(join(tmpdir(), "nodrail-empty-bin-"));
    const missing = await p.run("job", "run", "fix", "--event", "event.json");
    expect(missing.code).toBe(4);
    expect(missing.err).toContain("Job fix not started (run job:fix:ENG-7)");
    expect(p.calls()).toEqual([]);
    expect(
      p.events("job:fix:ENG-7").filter((e) => e.type === "run.finished"),
    ).toEqual([
      {
        type: "run.finished",
        job: "fix",
        attempt: 1,
        outcome: "not_started",
        exit_code: null,
      },
    ]);
  });

  test("plan says where each job runs, and a field must name a declared key", async () => {
    const p = await jobProject({ applied: false });
    const plan = await p.run("plan");
    expect(plan.out).toContain(
      "Job fix runs here, when a person or CI runs nodrail job run fix.",
    );
    expect(plan.out).toContain(
      "Job ci runs on GitHub Actions, in .github/workflows/nodrail-job-ci.yml, on issues (labeled) where label.name is agent.",
    );
    expect(plan.out).toContain(
      "Job nightly runs on GitHub Actions, in .github/workflows/nodrail-job-nightly.yml, on schedule 0 3 * * *; workflow_dispatch.",
    );
    p.write(
      "nodrail.yaml",
      p
        .read("nodrail.yaml")
        .replace(
          'fields: { issue: "{{ event.issue.key }}" }',
          'fields: { ticket: "{{ event.issue.key }}" }',
        ),
    );
    const lock = await p.run("policy", "lock");
    expect(lock.code).toBe(1);
    expect(lock.err).toContain(
      "jobs.fix (in nodrail.yaml): Field ticket names no declared key; declare it under keys:",
    );
  });
});

describe("a job in its GitHub Actions workflow", { timeout: GIT_TESTS }, () => {
  const LABELED = `
  labeled:
    on:
      - github: { issues: [labeled], if: { label.name: agent } }
      - manual: {}
    runs_on: github-actions
    team: release
    host: claude-code
    brief:
      template: "{{ job.trigger }}: {{ event.issue.title }}"
      fields: { issue: "{{ event.issue.key }}" }
`;

  test("runs on the event GitHub names, as its github trigger, and checks the if again", async () => {
    const p = await jobProject({ jobs: `${JOBS}${LABELED}` });
    p.write(
      "labeled.json",
      JSON.stringify({
        action: "labeled",
        label: { name: "agent" },
        issue: { key: "ENG-8", title: "$(touch pwned) `id`" },
      }),
    );
    p.write(
      "bug.json",
      JSON.stringify({
        action: "labeled",
        label: { name: "bug" },
        issue: { key: "ENG-8", title: "x" },
      }),
    );
    const args = ["job", "run", "labeled", "--event"];
    // Outside a workflow it isn't run, but --dry-run shows it.
    const outside = await p.run(...args, "labeled.json");
    expect(outside.code).toBe(4);
    const dry = await p.run(
      ...args,
      "labeled.json",
      "--github-event",
      "issues",
      "--dry-run",
    );
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("github: $(touch pwned) `id`");
    p.env.GITHUB_ACTIONS = "true";
    const ran = await p.run(
      ...args,
      "labeled.json",
      "--github-event",
      "issues",
    );
    expect(ran.code).toBe(0);
    expect(p.calls()).toEqual([
      {
        argv: ["-p", "--permission-mode", "dontAsk"],
        brief: "github: $(touch pwned) `id`",
        run: "job:labeled:ENG-8",
        issue: "ENG-8",
        job: "labeled",
      },
    ]);
    expect(existsSync(join(p.cwd, "pwned"))).toBe(false);
    expect(
      p.events("job:labeled:ENG-8").find((each) => each.type === "run.started"),
    ).toEqual({
      type: "run.started",
      job: "labeled",
      trigger: "github",
      attempt: 1,
    });
    const other = await p.run(...args, "bug.json", "--github-event", "issues");
    expect(other.code).toBe(4);
    expect(other.err).toContain(
      "Job labeled wasn't started: The issues event doesn't start job labeled: the issues event doesn't match its if: label.name is agent.",
    );
    const manual = await p.run(
      ...args,
      "labeled.json",
      "--github-event",
      "workflow_dispatch",
    );
    expect(manual.code).toBe(0);
    expect(p.calls().at(-1)!.brief).toBe("manual: $(touch pwned) `id`");
    expect(p.calls()).toHaveLength(2);
  });

  test("a workflow_run is taken only from this repository, as GITHUB_REPOSITORY names it", async () => {
    const p = await jobProject({
      jobs: `${JOBS}  after-ci:
    on: [{ github: { workflow_run: [completed], workflows: [CI] } }]
    runs_on: github-actions
    team: release
    host: claude-code
    brief: { template: "CI on {{ event.workflow_run.head_branch }}" }
`,
    });
    p.env.GITHUB_ACTIONS = "true";
    p.env.GITHUB_REPOSITORY = "acme/app";
    const runOf = (head: unknown) => {
      p.write(
        "run.json",
        JSON.stringify({
          action: "completed",
          workflow: { name: "CI" },
          workflow_run: {
            event: "push",
            head_branch: "main",
            head_repository: head,
          },
        }),
      );
      return p.run(
        "job",
        "run",
        "after-ci",
        "--event",
        "run.json",
        "--github-event",
        "workflow_run",
      );
    };
    // This repository is itself a fork: its own branches say fork: true.
    expect((await runOf({ full_name: "acme/app", fork: true })).code).toBe(0);
    const deleted = await runOf(null);
    expect(deleted.code).toBe(4);
    expect(deleted.err).toContain(
      "its workflow_run.head_repository.full_name is missing, not acme/app.",
    );
    expect((await runOf({ full_name: "mallory/app", fork: true })).code).toBe(
      4,
    );
    expect(p.calls()).toHaveLength(1);
  });

  test("in a workflow, the hook must still enforce the policy, or nothing starts", async () => {
    const p = await jobProject({ applied: false, jobs: `${JOBS}${LABELED}` });
    p.env.GITHUB_ACTIONS = "true";
    p.write(
      "labeled.json",
      JSON.stringify({
        action: "labeled",
        label: { name: "agent" },
        issue: { key: "ENG-8", title: "x" },
      }),
    );
    const ran = await p.run(
      "job",
      "run",
      "labeled",
      "--event",
      "labeled.json",
      "--github-event",
      "issues",
    );
    expect(ran.code).toBe(4);
    expect(ran.err).toContain("The policy isn't enforced here yet");
    expect(p.calls()).toEqual([]);
  });
});

/**
 * A launcher, run by its argument list: it logs its arguments, stdin and
 * what it was told of the run, then exits with the next of LAUNCHER_EXITS
 * (after LAUNCHER_SLEEP_MS).
 */
function fakeLauncher(folder: string) {
  const script = join(folder, "launcher.cjs");
  writeFileSync(
    script,
    `const fs = require("node:fs");
const log = process.env.LAUNCHER_LOG;
fs.appendFileSync(log, JSON.stringify({
  argv: process.argv.slice(2),
  brief: fs.readFileSync(0, "utf8"),
  run: process.env.NODRAIL_RUN,
  job: process.env.NODRAIL_JOB,
  issue: process.env.NODRAIL_ISSUE ?? null,
  token: process.env.NODRAIL_JOB_TOKEN ?? null,
  info: JSON.parse(process.env.NODRAIL_JOB_INFO),
}) + "\\n");
const exits = (process.env.LAUNCHER_EXITS || "0").split(",");
const calls = fs.readFileSync(log, "utf8").trim().split("\\n").length;
const code = Number(exits[Math.min(calls, exits.length) - 1]);
setTimeout(() => process.exit(code), Number(process.env.LAUNCHER_SLEEP_MS || 0));
`,
  );
  return script;
}

/** Arguments no shell or cmd.exe may read: each must arrive as it is. */
const TRICKY = [
  "two words",
  'say "hi"',
  "a&b|c>d",
  "%PATH%",
  "^caret",
  "$(id)",
  "back\\slash\\",
  "naïve ✓",
];

describe("a job run through its command", { timeout: GIT_TESTS }, () => {
  async function commandProject(extra = "") {
    const launcherDir = mkdtempSync(join(tmpdir(), "nodrail-launcher-"));
    const script = fakeLauncher(launcherDir);
    const command = JSON.stringify([process.execPath, script, ...TRICKY]);
    const p = await jobProject({
      applied: false,
      jobs: `${JOBS}  remote:
    on: [{ manual: {} }]
    runs_on: command
    command: ${command}
    agent: lead
    host: claude-code
    secrets: [REMOTE_TOKEN]
    brief:
      template: "Fix {{ event.issue.key }}: {{ event.issue.title }}"
      fields: { issue: "{{ event.issue.key }}" }
    timeout_minutes: 1
${extra}`,
    });
    const log = join(launcherDir, "launcher.log");
    p.env.LAUNCHER_LOG = log;
    p.env.REMOTE_TOKEN = "s3cret";
    // A token from elsewhere is never passed on.
    p.env.NODRAIL_JOB_TOKEN = "a".repeat(64);
    const calls = () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>)
        : [];
    const raw = (run: string) => readRun(ledgerDirectory(p.cwd, p.env), run);
    return { ...p, launcherCalls: calls, raw };
  }

  test("hands off the brief on stdin and the run in its env, argv intact, with no token", async () => {
    const p = await commandProject();
    const dry = await p.run(
      "job",
      "run",
      "remote",
      "--event",
      "event.json",
      "--dry-run",
      "--json",
    );
    const shown = JSON.parse(dry.out) as { command: string[]; env: object };
    expect(shown.command.slice(2)).toEqual(TRICKY);
    expect(shown.env).not.toHaveProperty("NODRAIL_JOB_TOKEN");
    expect(shown.env).toHaveProperty("NODRAIL_JOB_INFO");
    // The host doesn't run here, so nothing here must enforce it.
    const ran = await p.run("job", "run", "remote", "--event", "event.json");
    expect(ran.err).toBe("");
    expect(ran.code).toBe(0);
    const [call] = p.launcherCalls();
    expect(call).toEqual({
      argv: TRICKY,
      brief: "Fix ENG-7: Login {{ fails }}",
      run: "job:remote:ENG-7",
      job: "remote",
      issue: "ENG-7",
      token: null,
      info: {
        job: "remote",
        run: "job:remote:ENG-7",
        trigger: "manual",
        invocation: expect.stringMatching(/^[0-9a-f]{8}$/),
        host: "claude-code",
        agent: "lead",
        keys: { issue: "ENG-7" },
        timeout_minutes: 1,
      },
    });
    const events = p.raw("job:remote:ENG-7");
    const started = events.find((each) => each.type === "run.started")!;
    // No session can prove it is this run's: its start records no token.
    expect(started).not.toHaveProperty("token");
    expect(started).toMatchObject({ job: "remote", trigger: "manual" });
    expect(events.at(-1)).toMatchObject({
      type: "run.finished",
      outcome: "succeeded",
      exit_code: 0,
    });
    // Its launcher's files are kept from agents.
    expect((await p.run("apply", "--yes")).code).toBe(0);
  });

  test.each([
    ["0", 0, "succeeded"],
    ["3", 3, "refused"],
    ["4", 4, "not_started"],
    ["124", 124, "timed_out"],
    ["7", 1, "failed"],
  ] as const)(
    "the launcher's exit %s is the job's outcome",
    async (exit, code, outcome) => {
      const p = await commandProject();
      p.env.LAUNCHER_EXITS = exit;
      const ran = await p.run("job", "run", "remote", "--event", "event.json");
      expect(ran.code).toBe(code);
      expect(p.raw("job:remote:ENG-7").at(-1)).toMatchObject({
        type: "run.finished",
        outcome,
        exit_code: Number(exit),
      });
      if (outcome === "failed")
        expect(ran.err).toContain("the launcher exited with 7");
    },
  );

  test("its retries and timeout are the job's", async () => {
    const p = await commandProject(
      "    retry: { max: 1, on: [failed, timed_out] }\n",
    );
    p.env.LAUNCHER_EXITS = "1,0";
    const retried = await p.run(
      "job",
      "run",
      "remote",
      "--event",
      "event.json",
    );
    expect(retried.code).toBe(0);
    expect(retried.out).toContain(
      "Job remote failed (attempt 1 of 2): the launcher exited with 1. Trying again.",
    );
    expect(p.launcherCalls()).toHaveLength(2);
    p.env.LAUNCHER_EXITS = "0";
    p.env.LAUNCHER_SLEEP_MS = "60000";
    jobClock.minuteMs = 1500;
    try {
      const ran = await p.run("job", "run", "remote", "--event", "event.json");
      expect(ran.code).toBe(124);
      expect(ran.err).toContain("it ran past 1 min and was ended");
    } finally {
      jobClock.minuteMs = 60_000;
    }
  });

  test("a secret it names must be set before its launcher starts", async () => {
    const p = await commandProject();
    delete p.env.REMOTE_TOKEN;
    const missing = await p.run(
      "job",
      "run",
      "remote",
      "--event",
      "event.json",
    );
    expect(missing.code).toBe(4);
    expect(missing.err).toContain(
      "it needs REMOTE_TOKEN, which isn't set here.",
    );
    expect(p.launcherCalls()).toEqual([]);
  });
});

test("a token from elsewhere never reaches a launcher, in any case on Windows", () => {
  const env = { PATH: "/bin", NODRAIL_JOB_TOKEN: "a", nodrail_job_token: "b" };
  expect(withoutToken(env, "win32")).toEqual({ PATH: "/bin" });
  expect(withoutToken(env, "linux")).toEqual({
    PATH: "/bin",
    nodrail_job_token: "b",
  });
  // GitHub's means to ask for an OIDC token is nodrail job run's alone.
  expect(
    withoutToken(
      {
        PATH: "/bin",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.example/token",
        actions_id_token_request_token: "t",
      },
      "win32",
    ),
  ).toEqual({ PATH: "/bin" });
});

test.skipIf(windows)(
  "a launcher named from the project folder runs there, and agents can't change it",
  { timeout: GIT_TESTS },
  async () => {
    const launcherDir = mkdtempSync(join(tmpdir(), "nodrail-launcher-"));
    const script = fakeLauncher(launcherDir);
    const p = await jobProject({
      applied: false,
      jobs: `${JOBS}  remote:
    on: [{ manual: {} }]
    runs_on: command
    command: [ops/launch.sh, '.\\ops\\conf.json', ../outside.sh, --queue, agents, missing.sh]
    agent: lead
    host: claude-code
    brief: { template: "Tidy" }
`,
    });
    mkdirSync(join(p.cwd, "ops"));
    p.write("ops/conf.json", "{}");
    p.write(
      "ops/launch.sh",
      `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    );
    chmodSync(join(p.cwd, "ops/launch.sh"), 0o755);
    p.env.LAUNCHER_LOG = join(launcherDir, "launcher.log");
    const ran = await p.run("job", "run", "remote");
    expect(ran.code).toBe(0);
    expect(JSON.parse(readFileSync(p.env.LAUNCHER_LOG, "utf8")).argv).toEqual([
      ".\\ops\\conf.json",
      "../outside.sh",
      "--queue",
      "agents",
      "missing.sh",
    ]);
    expect((await p.run("apply", "--yes")).code).toBe(0);
    // Each argument that is a file in the project, however it is written.
    const listed = p.read(".nodrail/protected.txt").split("\n");
    expect(listed).toContain("ops/launch.sh");
    expect(listed).toContain("ops/conf.json");
    for (const other of ["../outside.sh", "outside.sh", "missing.sh", "agents"])
      expect(listed).not.toContain(other);
  },
);

/**
 * A `claude` that, with -p, sends its calls through the policy hook as
 * Claude Code would, running the command `.claude/settings.json` holds,
 * with a real nodrail on PATH; goes ahead only on the hook's allow, as
 * `dontAsk` does; logs each attempt's decisions, then exits or hangs as
 * FAKE_HOST_PLAN says for that attempt.
 */
function hookedHost(bin: string) {
  const script = join(bin, "claude-hooked.cjs");
  writeFileSync(
    script,
    `const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
if (process.argv[2] === "--version") { console.log("2.1.327 (Claude Code)"); process.exit(0); }
fs.readFileSync(0, "utf8");
const log = process.env.FAKE_HOST_LOG;
const attempt = (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\\n").length : 0) + 1;
const plan = JSON.parse(process.env.FAKE_HOST_PLAN)[attempt - 1];
const settings = JSON.parse(fs.readFileSync(".claude/settings.json", "utf8"));
const command = settings.hooks.PreToolUse[0].hooks[0].command;
const decisions = plan.sessions.map((session, at) => {
  const asked = spawnSync("/bin/sh", ["-c", command], {
    input: JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: session,
      cwd: process.cwd(),
      tool_name: "Read",
      tool_input: { file_path: process.cwd() + "/event.json" },
      tool_use_id: session + "-" + at,
    }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: process.cwd() },
    encoding: "utf8",
  });
  const answer = asked.stdout ? JSON.parse(asked.stdout).hookSpecificOutput : null;
  return { decision: answer ? answer.permissionDecision : "silent", why: (answer ? answer.permissionDecisionReason : "") + asked.stderr };
});
fs.appendFileSync(log, JSON.stringify({ attempt, decisions: decisions.map((each) => each.decision), why: decisions.map((each) => each.why) }) + "\\n");
if (plan.hang) setInterval(() => {}, 1000);
else process.exit(plan.exit || 0);
`,
  );
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  // The real nodrail, from source, where the hook command looks for it.
  const cli = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
  writeFileSync(
    join(bin, "nodrail"),
    `#!/bin/sh\nexec "${process.execPath}" --import "${import.meta.resolve("tsx")}" "${cli}" "$@"\n`,
  );
  chmodSync(join(bin, "nodrail"), 0o755);
  // git, so the hook finds the repository's own store, never the home's.
  const git = execFileSync("/bin/sh", ["-c", "command -v git"], {
    encoding: "utf8",
  }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\nexec "${git}" "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
}

const HOOKED = JOBS.replace(
  "    timeout_minutes: 5\n    retry: { max: 1, on: [failed] }",
  "    timeout_minutes: 1\n    retry: { max: 1, on: [timed_out] }",
);

describe.skipIf(windows)(
  "a job through the real policy hook",
  { timeout: 120_000 },
  () => {
    async function hooked() {
      const p = await jobProject({ jobs: HOOKED });
      hookedHost(p.env.PATH!);
      // Whatever the hook keeps stays in this test's folders.
      p.env.HOME = p.home;
      const decisions = () =>
        existsSync(p.env.FAKE_HOST_LOG!)
          ? readFileSync(p.env.FAKE_HOST_LOG!, "utf8")
              .trim()
              .split("\n")
              .map(
                (line) =>
                  (JSON.parse(line) as { decisions: string[] }).decisions,
              )
          : [];
      return { ...p, decisions };
    }

    test("the hook allows a job's allowed call, and only in a job's session", async () => {
      const p = await jobProject({ jobs: HOOKED });
      p.env.HOME = p.home;
      const settings = JSON.parse(p.read(".claude/settings.json")) as {
        hooks: { PreToolUse: { hooks: { command: string }[] }[] };
      };
      const argv = [
        ...settings.hooks.PreToolUse[0]!.hooks[0]!.command.matchAll(
          /"([^"]+)"|(\S+)/g,
        ),
      ]
        .map((m) => m[1] ?? m[2]!)
        .slice(1)
        .map((word) => word.replace("$CLAUDE_PROJECT_DIR", p.cwd));
      expect(argv.slice(0, 2)).toEqual(["policy", "hook"]);
      let call = 0;
      const decide = async (tool: string, input: object, env: object) => {
        for (const name of [
          "NODRAIL_JOB",
          "NODRAIL_RUN",
          "NODRAIL_ISSUE",
          "NODRAIL_JOB_TOKEN",
        ])
          delete p.env[name];
        Object.assign(p.env, env);
        const { out } = await p.runWith(
          {
            stdin: JSON.stringify({
              hook_event_name: "PreToolUse",
              session_id: `direct-${++call}`,
              cwd: p.cwd,
              tool_name: tool,
              tool_input: input,
              tool_use_id: `call-${call}`,
            }),
          },
          ...argv,
        );
        return out
          ? (
              JSON.parse(out) as {
                hookSpecificOutput: { permissionDecision: string };
              }
            ).hookSpecificOutput.permissionDecision
          : "silent";
      };
      const read = { file_path: join(p.cwd, "event.json") };
      const ledger = ledgerDirectory(p.cwd, p.env);
      const token = "ab".repeat(32);
      /** An attempt of job fix on `issue`, as nodrail job run records it. */
      const attempt = (
        issue: string,
        carried = token,
        deadline = new Date(Date.now() + 600_000),
      ) => {
        const run = `job:fix:${issue}`;
        record(ledger, run, {
          type: "run.started",
          at: new Date().toISOString(),
          job: "fix",
          trigger: "manual",
          invocation: "aaaa0001",
          attempt: 1,
          token: createHash("sha256").update(carried).digest("hex"),
          deadline: deadline.toISOString(),
        });
        return {
          env: {
            NODRAIL_JOB: "fix",
            NODRAIL_RUN: run,
            NODRAIL_ISSUE: issue,
            NODRAIL_JOB_TOKEN: token,
          },
          end: () =>
            record(ledger, run, {
              type: "run.finished",
              at: new Date().toISOString(),
              job: "fix",
              invocation: "aaaa0001",
              attempt: 1,
              outcome: "succeeded",
              exit_code: 0,
            }),
        };
      };
      // Interactive: an allowed call is left to Claude Code's own permissions.
      expect(await decide("Read", read, { NODRAIL_RUN: "mine" })).toBe(
        "silent",
      );
      // The marker alone, as anyone can set it, proves nothing.
      const forged = {
        NODRAIL_JOB: "fix",
        NODRAIL_RUN: "job:fix:ENG-1",
        NODRAIL_ISSUE: "ENG-1",
      };
      expect(await decide("Read", read, forged)).toBe("silent");
      // Each call on its own run and issue: one session per issue is the
      // policy's limit, and a run keeps the first value its key had.
      expect(
        await decide("Read", read, {
          ...forged,
          NODRAIL_RUN: "job:fix:ENG-4",
          NODRAIL_ISSUE: "ENG-4",
          NODRAIL_JOB_TOKEN: token,
        }),
      ).toBe("silent");
      // A running attempt whose token the session carries: the policy's
      // allow is Claude Code's allow, and the session joins the attempt.
      const running = attempt("ENG-2");
      expect(await decide("Read", read, running.env)).toBe("allow");
      expect(
        readRun(ledger, "job:fix:ENG-2").filter(
          (e) => e.type === "run.session",
        ),
      ).toHaveLength(1);
      // Another token doesn't match it.
      expect(
        await decide("Read", read, attempt("ENG-5", "cd".repeat(32)).env),
      ).toBe("silent");
      // Once the attempt has finished, its token proves nothing.
      // Past its deadline (an orphaned host), its token proves nothing.
      const orphaned = attempt("ENG-8", token, new Date(Date.now() - 1000));
      expect(await decide("Read", read, orphaned.env)).toBe("silent");
      const ended = attempt("ENG-6");
      ended.end();
      expect(await decide("Read", read, ended.env)).toBe("silent");
      // It lifts nothing the policy denies, nor a call no rule covers.
      expect(
        await decide("Bash", { command: "rm -rf build" }, attempt("ENG-3").env),
      ).toBe("deny");
    });

    test("a timed-out attempt's lease is given back, so its retry isn't refused on its own account", async () => {
      const p = await hooked();
      p.env.FAKE_HOST_PLAN = JSON.stringify([
        { sessions: ["first-session"], hang: true },
        { sessions: ["second-session"], exit: 0 },
      ]);
      // Long enough for the hook to answer the first call before the timeout.
      jobClock.minuteMs = 15_000;
      try {
        const ran = await p.run("job", "run", "fix", "--event", "event.json");
        expect(ran.err).not.toContain("refused");
        expect(ran.code).toBe(0);
      } finally {
        jobClock.minuteMs = 60_000;
      }
      expect(p.decisions(), readFileSync(p.env.FAKE_HOST_LOG!, "utf8")).toEqual(
        [["allow"], ["allow"]],
      );
      expect(
        p
          .events("job:fix:ENG-7")
          .flatMap((e) =>
            e.type === "run.finished" ? [`${e.attempt} ${e.outcome}`] : [],
          ),
      ).toEqual(["1 timed_out", "2 succeeded"]);
      // Only the live attempt's session holds the key now.
      const held = listLeases(nodrailDirectory(p.cwd, p.env), new Date(), {
        limit: "solo",
        value: "ENG-7",
      }).filter((lease) => !lease.expired);
      expect(held).toHaveLength(1);
    });

    test("a call the hook refuses for a full run limit ends the attempt refused, exit 3", async () => {
      const p = await hooked();
      // A second session on the same issue, as a race would start one.
      p.env.FAKE_HOST_PLAN = JSON.stringify([
        { sessions: ["first-session", "racing-session"], exit: 0 },
      ]);
      const ran = await p.run("job", "run", "fix", "--event", "event.json");
      expect(p.decisions(), readFileSync(p.env.FAKE_HOST_LOG!, "utf8")).toEqual(
        [["allow", "deny"]],
      );
      expect(ran.code).toBe(3);
      expect(ran.err).toContain(
        "Job fix refused (run job:fix:ENG-7): a run limit refused its calls while it ran",
      );
      expect(
        p.events("job:fix:ENG-7").filter((e) => e.type === "run.limited"),
      ).toEqual([
        {
          type: "run.limited",
          limit: "solo",
          at: undefined,
          invocation: undefined,
          attempt: 1,
          // The racing session's, as leases name it.
          session: expect.stringMatching(/^[0-9a-f]{12}$/),
        },
      ]);
      // Both sessions joined the attempt.
      expect(
        p.events("job:fix:ENG-7").filter((e) => e.type === "run.session"),
      ).toHaveLength(2);
    });
  },
);

describe("the launcher", () => {
  const fake = (body: string) => {
    const folder = mkdtempSync(join(tmpdir(), "nodrail-launch-"));
    const script = join(folder, "host.cjs");
    writeFileSync(script, body);
    return { folder, script };
  };
  const quiet = { out: () => {}, err: () => {} };

  test("passes stdin, streams output and gives the exit code", async () => {
    const { folder, script } = fake(
      `const text = require("node:fs").readFileSync(0, "utf8");
process.stdout.write("got " + text); process.stderr.write("warn"); process.exit(4);`,
    );
    const out: string[] = [];
    const err: string[] = [];
    const ended = await launch({
      command: process.execPath,
      args: [script],
      cwd: folder,
      env: process.env,
      stdin: "the brief",
      timeoutMs: 30_000,
      out: (text) => out.push(text),
      err: (text) => err.push(text),
    });
    expect(ended).toEqual({ exitCode: 4, timedOut: false, interrupted: false });
    expect(out.join("")).toBe("got the brief");
    expect(err.join("")).toBe("warn");
  });

  test.skipIf(windows)(
    "ends the whole process tree at the timeout",
    async () => {
      const { folder, script } = fake(
        `const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
require("node:fs").writeFileSync("PID", String(child.pid));
setInterval(() => {}, 1000);`,
      );
      const started = Date.now();
      const ended = await launch({
        command: process.execPath,
        args: [script],
        cwd: folder,
        env: process.env,
        stdin: "",
        timeoutMs: 500,
        graceMs: 1000,
        ...quiet,
      });
      expect(ended.timedOut).toBe(true);
      expect(ended.exitCode).toBeNull();
      expect(Date.now() - started).toBeLessThan(10_000);
      const grandchild = Number(readFileSync(join(folder, "PID"), "utf8"));
      // Gone with its parent: signalling it finds no process.
      await new Promise((done) => setTimeout(done, 200));
      expect(() => process.kill(grandchild, 0)).toThrow();
    },
    20_000,
  );

  test.skipIf(windows)(
    "a host that ignores SIGTERM is killed after the grace",
    async () => {
      const { folder, script } = fake(
        `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`,
      );
      const ended = await launch({
        command: process.execPath,
        args: [script],
        cwd: folder,
        env: process.env,
        stdin: "",
        timeoutMs: 300,
        graceMs: 300,
        ...quiet,
      });
      expect(ended).toMatchObject({ timedOut: true, exitCode: null });
    },
    20_000,
  );

  test("each host's command line is fixed: nothing prompts, the brief never reaches its arguments", () => {
    expect(hostCommand("claude-code")).toEqual({
      command: "claude",
      args: ["-p", "--permission-mode", "dontAsk"],
    });
    expect(hostCommand("codex")).toEqual({
      command: "codex",
      args: [
        "exec",
        "--sandbox",
        "workspace-write",
        "--config",
        'approval_policy="never"',
        "-",
      ],
    });
    for (const host of ["claude-code", "codex"] as const)
      expect(hostCommand(host).args.join(" ")).not.toMatch(
        /bypass|dangerously|full-access/i,
      );
  });

  test("the checks server goes before Codex's prompt argument, as its config", () => {
    const io = {
      cwd: mkdtempSync(join(tmpdir(), "p-")),
      home: mkdtempSync(join(tmpdir(), "h-")),
      env: {},
    };
    const job = { runs_on: "local", host: "codex" } as Parameters<
      typeof starter
    >[1];
    const document = compiled(`- rule: Checks
  tool: checks
  operation: nodrail_run_check
  resource: { kind: mcp_tool, match: any }
  effect: allow
`);
    const launched = starter({ io } as Parameters<typeof starter>[0], job, {
      checks: true,
      document,
    });
    expect(launched.args).toEqual([
      "exec",
      "--sandbox",
      "workspace-write",
      "--config",
      'approval_policy="never"',
      "--config",
      'mcp_servers.checks.command="nodrail"',
      "--config",
      'mcp_servers.checks.args=["mcp","--allow-checks"]',
      "-",
    ]);
    // Codex reads each value as TOML: a string and an array of strings,
    // whatever the path holds.
    for (const command of ["nodrail", 'C:\\tools\\node "x".exe', "ünï ✓"]) {
      const server = { command, args: [command, "mcp", "--allow-checks"] };
      const values = [
        `mcp_servers.checks.command=${JSON.stringify(server.command)}`,
        `mcp_servers.checks.args=${JSON.stringify(server.args)}`,
      ].map((pair) => tomlParse(`v = ${pair.slice(pair.indexOf("=") + 1)}`).v);
      expect(values).toEqual([server.command, server.args]);
    }
    // No rule lets an agent call it: none.
    const none = starter({ io } as Parameters<typeof starter>[0], job, {
      checks: true,
      document: compiled(
        "- rule: Read\n  tool: files\n  operation: file.read\n  resource: { kind: file, match: any }\n  effect: allow\n",
      ),
    });
    expect(none.args.join(" ")).not.toContain("mcp_servers");
    // Codex in a read-only sandbox: the server would run outside it.
    mkdirSync(join(io.cwd, ".codex"));
    writeFileSync(
      join(io.cwd, ".codex", "config.toml"),
      'sandbox_mode = "read-only"\n',
    );
    const readOnly = starter({ io } as Parameters<typeof starter>[0], job, {
      checks: true,
      document,
    });
    expect(readOnly.args).toContain("read-only");
    expect(readOnly.args.join(" ")).not.toContain("mcp_servers");
  });

  test("Codex keeps a read-only sandbox its config sets, and is never loosened", () => {
    const home = mkdtempSync(join(tmpdir(), "nodrail-codex-home-"));
    const cwd = mkdtempSync(join(tmpdir(), "nodrail-codex-project-"));
    expect(codexReadOnly(cwd, home, {})).toBe(false);
    mkdirSync(join(home, ".codex"));
    writeFileSync(
      join(home, ".codex", "config.toml"),
      'model = "x"\n[profiles.ro]\nsandbox_mode = "read-only"\n',
    );
    // A profile's isn't the config's own.
    expect(codexReadOnly(cwd, home, {})).toBe(false);
    mkdirSync(join(cwd, ".codex"));
    writeFileSync(
      join(cwd, ".codex", "config.toml"),
      'sandbox_mode = "read-only" # the project\n',
    );
    expect(codexReadOnly(cwd, home, {})).toBe(true);
    const other = mkdtempSync(join(tmpdir(), "nodrail-codex-home-"));
    writeFileSync(join(other, "config.toml"), "sandbox_mode = 'read-only'\n");
    expect(codexReadOnly(home, home, { CODEX_HOME: other })).toBe(true);
    expect(hostCommand("codex", { readOnly: true }).args).toEqual([
      "exec",
      "--sandbox",
      "read-only",
      "--config",
      'approval_policy="never"',
      "-",
    ]);
  });

  test.skipIf(windows)(
    "a reader of nodrail's output that goes away doesn't end it or leave the host",
    async () => {
      const { folder, script } = fake(
        `const line = "host output ".repeat(100) + "\\n";
let left = 400;
const more = () => { while (left-- > 0) if (!process.stdout.write(line)) return process.stdout.once("drain", more); setTimeout(() => process.exit(0), 300); };
more();`,
      );
      const runner = join(folder, "runner.mjs");
      writeFileSync(
        runner,
        `import { writeFileSync } from "node:fs";
import { launch } from ${JSON.stringify(new URL("../src/jobs/launch.ts", import.meta.url).href)};
const ended = await launch({
  command: process.execPath, args: [${JSON.stringify(script)}], cwd: ${JSON.stringify(folder)},
  env: process.env, stdin: "", timeoutMs: 60000,
  out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text),
});
process.stdout.write("after the host\\n");
writeFileSync(${JSON.stringify(join(folder, "RESULT"))}, JSON.stringify(ended));`,
      );
      const child = spawn(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), runner],
        { cwd: folder, stdio: ["ignore", "pipe", "inherit"] },
      );
      // Like \`| head -3\`: read a little, then go away.
      await new Promise((done) => child.stdout.once("data", done));
      child.stdout.destroy();
      const code = await new Promise((done) => child.on("exit", done));
      expect(code).toBe(0);
      expect(JSON.parse(readFileSync(join(folder, "RESULT"), "utf8"))).toEqual({
        exitCode: 0,
        timedOut: false,
        interrupted: false,
      });
    },
    30_000,
  );

  test("each way a pipe says its reader has gone is dropped; any other error still ends nodrail", () => {
    const pipe = new EventEmitter();
    quietPipe(pipe);
    const failure = (code: string) =>
      Object.assign(new Error(`write ${code}`), { code });
    // Which one a write sees depends on the platform and on timing: EPIPE,
    // ENOTCONN or ECONNRESET on a POSIX socket pair, EPIPE or EOF on a
    // Windows pipe, then the destroyed stream's own codes.
    for (const code of [
      "EPIPE",
      "ENOTCONN",
      "ECONNRESET",
      "EOF",
      "ERR_STREAM_DESTROYED",
      "ERR_STREAM_WRITE_AFTER_END",
    ])
      expect(() => pipe.emit("error", failure(code))).not.toThrow();
    expect(() => pipe.emit("error", failure("ENOSPC"))).toThrow("write ENOSPC");
    expect(() => pipe.emit("error", new Error("no code"))).toThrow("no code");
  });

  test("on Windows the tree is ended by taskkill from the system folder, never PATH's", () => {
    const ran: { command: string; args: readonly string[] }[] = [];
    const run = ((command: string, args: readonly string[]) => {
      ran.push({ command, args });
      return { status: 0 };
    }) as unknown as typeof spawnSync;
    endTree({ pid: 4321 }, "SIGTERM", {
      platform: "win32",
      env: { SystemRoot: "C:\\Windows", PATH: "C:\\planted" },
      run,
    });
    expect(ran).toEqual([
      {
        command: "C:\\Windows\\System32\\taskkill.exe",
        args: ["/PID", "4321", "/T", "/F"],
      },
    ]);
    // A process that never started has nothing to end.
    endTree({ pid: undefined }, "SIGTERM", { platform: "win32", env: {}, run });
    expect(ran).toHaveLength(1);
  });

  test.skipIf(windows)(
    "an interrupt ends the host, and a second one kills it without the grace",
    async () => {
      const { folder, script } = fake(
        `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync("UP", ""); setInterval(() => {}, 1000);`,
      );
      // A runner of its own, so the signals reach it and not this test.
      const runner = join(folder, "runner.mjs");
      writeFileSync(
        runner,
        `import { launch } from ${JSON.stringify(new URL("../src/jobs/launch.ts", import.meta.url).href)};
const ended = await launch({
  command: process.execPath, args: [${JSON.stringify(script)}], cwd: ${JSON.stringify(folder)},
  env: process.env, stdin: "", timeoutMs: 600000, graceMs: 600000,
  out: () => {}, err: () => {},
});
process.stdout.write(JSON.stringify(ended));`,
      );
      const child = spawn(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), runner],
        { cwd: folder, stdio: ["ignore", "pipe", "inherit"] },
      );
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
      // "close", not "exit": "exit" can come before the last of stdout.
      const exited = new Promise((done) => child.on("close", done));
      const started = Date.now();
      while (!existsSync(join(folder, "UP"))) {
        expect(Date.now() - started).toBeLessThan(15_000);
        await new Promise((done) => setTimeout(done, 50));
      }
      child.kill("SIGINT");
      // The host ignores SIGTERM: only the second interrupt ends it.
      await new Promise((done) => setTimeout(done, 300));
      child.kill("SIGINT");
      await exited;
      expect(JSON.parse(out)).toEqual({
        exitCode: null,
        timedOut: false,
        interrupted: true,
      });
      expect(Date.now() - started).toBeLessThan(15_000);
    },
    30_000,
  );

  test("on Windows a host is looked for on PATH only, never in the working folder", async () => {
    const folder = mkdtempSync(join(tmpdir(), "nodrail-launch-win-"));
    writeFileSync(join(folder, "claude.cmd"), "@echo planted\r\n");
    const ended = await launch({
      command: "claude",
      args: ["-p"],
      cwd: folder,
      env: { PATH: "C:\\nowhere", PATHEXT: ".CMD" },
      stdin: "brief",
      timeoutMs: 1000,
      platform: "win32",
      ...quiet,
    });
    expect(ended).toEqual({
      exitCode: null,
      timedOut: false,
      interrupted: false,
      error: "claude isn't on PATH",
    });
  });

  test("a host that isn't there fails its attempt, said plainly", async () => {
    const ended = await launch({
      command: join(tmpdir(), "no-such-host-here"),
      args: [],
      cwd: tmpdir(),
      env: process.env,
      stdin: "",
      timeoutMs: 1000,
      ...quiet,
    });
    expect(ended.exitCode).toBeNull();
    expect(ended.error).toContain("ENOENT");
  });
});

// The fake host's own check: it never runs a real Claude Code.
test("the fake host is the one on PATH", () => {
  const bin = tools();
  fakeHost(bin);
  const found = spawnSync(
    join(bin, windows ? "claude.cmd" : "claude"),
    ["--version"],
    {
      encoding: "utf8",
      shell: windows,
    },
  );
  expect(found.stdout).toContain("2.1.327 (Claude Code)");
});

test("docs/jobs.md: its example declares valid jobs, and its exit codes are the command's", () => {
  const page = readFileSync(
    new URL("../docs/jobs.md", import.meta.url),
    "utf8",
  );
  const [, example = ""] = /```yaml fragment\n([\s\S]*?)```/.exec(page) ?? [];
  const declared = parse(example) as { keys: unknown; jobs: unknown };
  expect(keysField.safeParse(declared.keys).success).toBe(true);
  expect(jobsField.safeParse(declared.jobs).error).toBeUndefined();
  // The Team it starts has the job's agent as its entry.
  const [, resources = ""] =
    /```yaml\n(apiVersion[\s\S]*?)```/.exec(page) ?? [];
  const team = parseAllDocuments(resources)
    .map((doc) => doc.toJS() as { kind: string; spec: { entry?: string } })
    .find((doc) => doc.kind === "Team");
  const jobs = jobsField.parse(declared.jobs);
  expect(team?.spec.entry).toBe(jobs["fix-issue"]!.agent);
  for (const [outcome, code] of Object.entries(OUTCOME_EXIT))
    expect(page).toMatch(
      new RegExp(`^\\| \`${outcome}\` .*\\| ${code} +\\|$`, "m"),
    );
});

test("docs/jobs.md: its inputs example reads queries it saves", () => {
  const page = readFileSync(
    new URL("../docs/jobs.md", import.meta.url),
    "utf8",
  );
  const [, example = ""] = [
    ...page.matchAll(/```yaml fragment\n([\s\S]*?)```/g),
  ].map((match) => match[1]);
  const declared = parse(example) as { queries: unknown; jobs: unknown };
  const queries = queriesField.parse(declared.queries);
  const jobs = jobsField.parse(declared.jobs);
  const inputs = Object.values(jobs).flatMap((job) =>
    Object.values(job.brief.inputs ?? {}),
  );
  expect(inputs.length).toBeGreaterThan(0);
  for (const input of inputs) expect(queries).toHaveProperty(input.query);
});

const INPUT_JOBS = `keys:
  issue:
    from: [env:NODRAIL_ISSUE]
    pattern: "[A-Z]+-\\\\d+"
queries:
  lessons: { where: { verdict: fail } }
  scorecard: { group_by: revision, measures: [count] }
jobs:
  learn:
    on: [{ manual: {} }]
    runs_on: local
    team: release
    host: claude-code
    brief:
      template: "Lessons:\\n{{ inputs.lessons }}\\nCite: {{ inputs.lessons.ids }} ({{ inputs.lessons.count }})\\n{{ inputs.card }}"
      inputs:
        lessons: { query: lessons, limit: 2 }
        card: { query: scorecard, since: 7d, limit: 0 }
  remote:
    on: [{ manual: {} }]
    runs_on: command
    command: [./launch.sh]
    team: release
    host: claude-code
    brief:
      template: "{{ inputs.lessons }}"
      inputs: { lessons: { query: lessons } }
`;

describe("a job's inputs", { timeout: GIT_TESTS }, () => {
  /** Steps a qa agent finished earlier, in this machine's ledger. */
  function seed(p: { cwd: string; env: Record<string, string | undefined> }) {
    const ledger = ledgerDirectory(p.cwd, p.env);
    const now = Date.now();
    const finish = (run: string, step: string, ago: number, verdict: string) =>
      record(ledger, run, {
        type: "step.finished",
        step,
        agent: "qa",
        at: new Date(now - ago).toISOString(),
        verdict,
        findings: [],
        usage: {},
        revision: `sha256:${(ago > 2000 ? "1" : "2").repeat(64)}`,
        receipt: {
          name: "qa",
          contract: `sha256:${"c".repeat(64)}`,
          state: "valid",
          via: "stop",
          value: { verdict, note: "kept on this machine {{ event.x }}" },
          findings: 0,
          issues: [],
          reason: null,
        },
      } as never);
    finish("feat/a", "qa-1", 3000, "fail");
    finish("feat/b", "qa-2", 2000, "fail");
    finish("feat/c", "qa-3", 1000, "fail");
    finish("feat/c", "qa-4", 500, "pass");
  }

  test("reads its saved queries into the brief, and records what it read", async () => {
    const p = await jobProject({ jobs: INPUT_JOBS });
    seed(p);
    const ran = await p.run("job", "run", "learn");
    expect(ran.err).toBe("");
    expect(ran.code).toBe(0);
    const [call] = p.calls();
    const brief = call!.brief;
    expect(brief).toContain(
      "[input lessons: query lessons, local, last 30d, 2 steps]",
    );
    // Untrusted text: as JSON, never read as a placeholder.
    expect(brief).toContain('"note":"kept on this machine {{ event.x }}"');
    // One id a line, each a JSON string.
    expect(brief).toContain('Cite: "feat/c#qa-3"\n"feat/b#qa-2" (2)');
    // The newest two it asked for, and the scorecard's rows alone.
    expect(brief).not.toContain("qa-1");
    expect(brief).toContain(
      `[input card: query scorecard, local, last 7d, 0 steps, by revision]\n{"count":1,"group":"sha256:${"1".repeat(64)}"}\n{"count":3,"group":"sha256:${"2".repeat(64)}"}`,
    );
    const [started] = readRun(ledgerDirectory(p.cwd, p.env), call!.run).filter(
      (event) => event.type === "run.started",
    );
    expect(started).toMatchObject({
      inputs: [
        {
          name: "lessons",
          query: "lessons",
          source: "local",
          count: 2,
          steps: [
            { run: "feat/c", step: "qa-3" },
            { run: "feat/b", step: "qa-2" },
          ],
        },
        { name: "card", query: "scorecard", count: 0, steps: [] },
      ],
    });
    const digest = (started as { inputs: { digest: string }[] }).inputs[0]!
      .digest;
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    // The same saved query, the same digest, run after run.
    await p.run("job", "run", "learn");
    const again = readRun(ledgerDirectory(p.cwd, p.env), p.calls()[1]!.run)
      .filter((event) => event.type === "run.started")
      .map((event) => (event as { inputs: { digest: string }[] }).inputs[0]!);
    expect(again[0]!.digest).toBe(digest);
    // The listing says what the attempt read.
    const listed = await p.run("runs", "query", "--list", "5");
    expect(listed.code).toBe(0);
    const shown = await p.run("runs", "query", "--group-by", "revision");
    expect(shown.out).toContain(`sha256:${"1".repeat(64)}`);
  });

  test("a job that runs elsewhere gets only what may leave this machine", async () => {
    const p = await jobProject({ applied: false, jobs: INPUT_JOBS });
    seed(p);
    const dry = await p.run("job", "run", "remote", "--dry-run", "--json");
    expect(dry.err).toBe("");
    const shown = JSON.parse(dry.out) as {
      brief: string;
      inputs: { count: number }[];
    };
    // Its receipt's contract isn't one the locked policy declares: no value leaves.
    expect(shown.brief).not.toContain("kept on this machine");
    expect(shown.brief).toContain('"value":null');
    expect(shown.inputs[0]).toMatchObject({ count: 3 });
    const plan = await p.run("plan");
    expect(plan.out).toContain(
      "Job remote's input lessons reads query lessons on this machine and goes to its command runner with only what may leave it",
    );
  });

  test("a command job gets a receipt's shared fields from values read under its contract now, its runs by ref", async () => {
    const shapes = `shapes:
  review:
    properties:
      verdict: { values: [pass, fail], role: verdict }
      ticket: { type: integer, min: 0 }
      lesson: { type: string, max: 200, share: cloud }
      note: { type: string, max: 200 }
receipts:
  publisher: { shape: review }
`;
    const relay = `  relay:
    on: [{ manual: {} }]
    runs_on: command
    command: ${JSON.stringify([process.execPath, "-e", "0"])}
    team: release
    host: claude-code
    brief:
      template: "{{ inputs.held }}"
      inputs: { held: { query: lessons } }
`;
    const p = await jobProject({
      applied: false,
      jobs: `${INPUT_JOBS}${relay}${shapes}`,
      files: {
        "resources/agents.yaml": RESOURCES["resources/agents.yaml"].replace(
          "kind: Agent\nmetadata: { name: publisher }",
          "kind: Agent\nmetadata: { name: publisher }\nspec: { receipt: publisher }",
        ),
      },
    });
    const effective = fileOf(
      planFor(p, "claude-code"),
      ".nodrail/effective.yaml",
    );
    const compiled = compilePolicies([{ name: "effective", text: effective }]);
    if (!compiled.ok) throw new Error("the effective policy doesn't compile");
    const document = compiled.document as {
      receipts: Record<string, { contract: string }>;
    };
    const now = document.receipts.publisher!.contract;
    const ledger = ledgerDirectory(p.cwd, p.env);
    const at = new Date().toISOString();
    const finish = (
      run: string,
      step: string,
      contract: string,
      value: Record<string, unknown>,
    ) =>
      record(ledger, run, {
        type: "step.finished",
        step,
        agent: "publisher",
        // Finished at the same instant: the order breaks the tie by run.
        at,
        verdict: "fail",
        findings: [],
        usage: {},
        receipt: {
          name: "publisher",
          contract,
          state: "valid",
          via: "stop",
          value,
          findings: 0,
          issues: [],
          reason: null,
        },
      } as never);
    finish("job:fix:ENG-7", "p-1", now, {
      verdict: "fail",
      ticket: 7,
      lesson: "Run the tests first",
      note: "the customer is Acme",
    });
    // Read when ticket was free text, under the contract of the same name then.
    finish("job:fix:ENG-8", "p-2", `sha256:${"0".repeat(64)}`, {
      verdict: "fail",
      ticket: "call Ana on +34 600 000 000",
      lesson: "old lesson",
      note: "old note",
    });
    const dry = await p.run("job", "run", "remote", "--dry-run", "--json");
    expect(dry.err).toBe("");
    const { brief } = JSON.parse(dry.out) as { brief: string };
    expect(brief).toContain('"lesson":"Run the tests first"');
    expect(brief).toContain('"ticket":7');
    expect(brief).not.toContain("Acme");
    expect(brief).not.toContain("old lesson");
    expect(brief).not.toContain("Ana");
    // Runs by their ref: a run's name holds the issue, a key kept here.
    expect(brief).not.toContain("ENG-");
    expect(brief).toContain(runRef("job:fix:ENG-7"));
    // Run for real: the ledger keeps the names, and the start the control
    // plane gets names each run by its ref, once.
    const ran = await p.run("job", "run", "relay", "--json");
    expect(ran.code).toBe(0);
    const { run } = JSON.parse(ran.out) as { run: string };
    const [started] = readRun(ledger, run).filter(
      (event) => event.type === "run.started",
    );
    const steps = (started as { inputs: { steps: object[] }[] }).inputs[0]!
      .steps;
    expect(steps).toEqual([
      { run: "job:fix:ENG-7", step: "p-1" },
      { run: "job:fix:ENG-8", step: "p-2" },
    ]);
    const item = lifecycleItem(run, started!, {
      runner: "command",
      trigger: "manual",
    })!;
    expect(
      (item.lifecycle as { inputs: { steps: { run: string }[] }[] }).inputs[0]!
        .steps,
    ).toEqual([
      { run: runRef("job:fix:ENG-7"), step: "p-1" },
      { run: runRef("job:fix:ENG-8"), step: "p-2" },
    ]);
  });

  test("a Cloud input's token stays with nodrail job run", () => {
    const job = {
      brief: {
        template: "x",
        inputs: {
          card: { query: "q", limit: 0, source: "cloud" as const },
        },
      },
    };
    const env = { NODRAIL_TOKEN: "ndp_x", HOME: "/h" };
    expect(withoutToken(env, "linux", job)).toEqual({ HOME: "/h" });
    expect(withoutToken({ nodrail_token: "x" }, "win32", job)).toEqual({});
    // Listed under secrets, the agent gets it for its own use.
    expect(
      withoutToken(env, "linux", { ...job, secrets: ["NODRAIL_TOKEN"] }),
    ).toEqual(env);
    // A job that reads no Cloud keeps it, for the hook's remote evidence.
    expect(withoutToken(env, "linux", { brief: { template: "x" } })).toEqual(
      env,
    );
  });

  test("an empty ledger is an empty input, said so", async () => {
    const p = await jobProject({ applied: false, jobs: INPUT_JOBS });
    const dry = await p.run("job", "run", "learn", "--dry-run");
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("[nothing matched]");
    expect(dry.out).toContain("Cite:  (0)");
  });

  test("lock refuses an input whose query nodrail.yaml doesn't save", async () => {
    const p = project({
      ...RESOURCES,
      "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}${INPUT_JOBS.replace("query: scorecard", "query: nothing")}`,
      "policies/base.yaml": POLICY,
    });
    const lock = await p.run("policy", "lock");
    expect(lock.code).not.toBe(0);
    expect(lock.err).toContain(
      "Input card reads query nothing, which nodrail.yaml doesn't save under queries:",
    );
  });
});
