// `nodrail job run`: a declared job run on this machine. Only from the
// locked setup and where the host enforces the policy; the brief on the
// host's stdin; the run named and its keys set, so a full run limit refuses
// it; retries and outcomes in the run's ledger; and the launcher's timeout
// ending the whole process tree. The host is a fake on PATH, never a real
// Claude Code or Codex.
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  ledgerDirectory,
  nodrailDirectory,
  readRun,
  record,
  stopInLedger,
} from "@nodrail/sdk/ledger";
import { admitLeases } from "../../sdk/src/lease-store.ts";
import { parse } from "yaml";
import { keysField } from "@nodrail/sdk";
import { jobsField } from "@nodrail/sdk/yaml";
import { OUTCOME_EXIT } from "../src/commands/job.ts";
import { hostCommand, launch } from "../src/jobs/launch.ts";
import { HELP } from "../src/cli.ts";
import { locked, RESOURCES, tools, windows } from "./support/setup-project.ts";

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
    on: [{ github: { issues: [labeled] } }]
    runs_on: github-actions
    team: release
    host: claude-code
    brief: { template: "x" }
  nightly:
    on: [{ schedule: { cron: "0 3 * * *" } }]
    runs_on: local
    team: release
    host: claude-code
    secrets: [NIGHTLY_TOKEN]
    brief: { template: "x" }
`;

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
}) + "\\n");
const exits = (process.env.FAKE_HOST_EXITS || "0").split(",");
const calls = fs.readFileSync(log, "utf8").trim().split("\\n").length;
console.log("host working");
process.exit(Number(exits[Math.min(calls, exits.length) - 1]));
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
async function jobProject({ applied = true, jobs = JOBS } = {}) {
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
              },
          )
      : [];
  const events = (run: string) =>
    // When each was recorded is the clock's: left out, as toEqual leaves undefined.
    readRun(ledgerDirectory(p.cwd, p.env), run).map((event) => ({
      ...event,
      at: undefined,
    }));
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
      host: "claude-code",
      command: ["claude", "-p"],
      env: { NODRAIL_ISSUE: "ENG-7", NODRAIL_RUN: "job:fix:ENG-7" },
      secrets: [],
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
        argv: ["-p"],
        brief: "Fix ENG-7: Login {{ fails }} (manual)",
        run: "job:fix:ENG-7",
        issue: "ENG-7",
      },
    ]);
    expect(p.events("job:fix:ENG-7")).toEqual([
      { type: "run.started", job: "fix", trigger: "manual", attempt: 1 },
      {
        type: "run.finished",
        job: "fix",
        attempt: 1,
        outcome: "succeeded",
        exit_code: 0,
      },
    ]);
    // The local listing and the step query show the job and how it ended.
    const ledger = ledgerDirectory(p.cwd, p.env);
    const at = new Date().toISOString();
    record(ledger, "job:fix:ENG-7", {
      type: "step.started",
      step: "s1",
      agent: "lead",
      at,
    });
    record(ledger, "job:fix:ENG-7", {
      type: "step.finished",
      step: "s1",
      agent: "lead",
      at,
      verdict: null,
      findings: [],
      usage: {},
    });
    const query = await p.run("runs", "query", "--list", "5");
    expect(query.out).toContain(
      "lead  no verdict  job:fix:ENG-7 · s1 · job fix succeeded",
    );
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
    ).toEqual(["run.started", "1 failed 3", "run.started", "2 succeeded 0"]);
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
    expect(refused.code).toBe(2);
    expect(refused.err).toContain(
      "nodrail: Job fix refused (run job:fix:ENG-7): Run limit solo allows 1 live session with key issue ENG-7, and run acme/app/feat-x holds one (session ",
    );
    expect(p.calls()).toEqual([]);
    expect(p.events("job:fix:ENG-7")).toEqual([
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
    expect(inactive.code).toBe(1);
    expect(inactive.err).toContain(
      "nodrail: Job fix wasn't started: The policy isn't enforced here yet (inactive)",
    );
    expect(p.calls()).toEqual([]);
    expect(p.events("job:fix:ENG-7")).toEqual([]);
  });

  test.each([
    [
      ["job", "run", "nope"],
      "nodrail.yaml declares no job nope; it declares fix, once, ci, nightly.",
    ],
    [
      ["job", "run", "ci"],
      "Job ci runs on github-actions; this nodrail runs only runs_on: local jobs.",
    ],
    [
      ["job", "run", "nightly"],
      "Job nightly has no manual trigger, so nodrail job run doesn't start it; add - manual: {} to its on.",
    ],
    [
      ["job", "run", "fix"],
      "Job fix's brief can't be filled: {{ event.issue.key }} names nothing in the event.",
    ],
    [
      ["job", "run", "fix", "--event", "missing.json"],
      "The event missing.json can't be read",
    ],
  ])("refuses %j before anything starts", async (argv, message) => {
    const p = await jobProject();
    const refused = await p.run(...argv);
    expect(refused.code).toBe(1);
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
    expect(missing.code).toBe(1);
    expect(missing.err).toContain(
      "Job once needs TIDY_TOKEN, which isn't set here.",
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
        "Usage: nodrail job run <name> [--event <file.json>] [--dry-run]",
      );
    }
    expect((await p.run("job", "run", "Fix")).err).toContain(
      "\"Fix\" isn't a job's name.",
    );
    expect(HELP).toContain("job run <name>");
  });

  test("plan says what it doesn't run, and a field must name a declared key", async () => {
    const p = await jobProject({ applied: false });
    const plan = await p.run("plan");
    expect(plan.out).toContain(
      "Job ci runs on github-actions, which this nodrail doesn't set up yet; nodrail job run refuses it.",
    );
    expect(plan.out).toContain(
      "Job nightly: its schedule trigger needs runs_on: github-actions; here only nodrail job run starts it.",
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

  test("each host's command line is fixed: the brief never reaches its arguments", () => {
    expect(hostCommand("claude-code")).toEqual({
      command: "claude",
      args: ["-p"],
    });
    expect(hostCommand("codex")).toEqual({
      command: "codex",
      args: ["exec", "-"],
    });
  });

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
  for (const [outcome, code] of Object.entries(OUTCOME_EXIT))
    expect(page).toMatch(
      new RegExp(`^\\| \`${outcome}\` .*\\| ${code} +\\|$`, "m"),
    );
});
