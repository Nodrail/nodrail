// Jobs (`jobs:` in nodrail.yaml): the declaration, checked strictly and
// against the rest of the setup; the brief, filled by substitution only;
// the run a job is named by and the key values it gives; and the run's
// lifecycle events.
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { listLeases } from "../src/lease-list";
import {
  invalidField,
  projectManifest,
  setupFields,
} from "../src/project-manifest";
import { SETUP_KEYS } from "../src/shapes/grammar";
import {
  BriefError,
  MAX_BRIEF,
  MAX_BRIEF_VALUE,
  jobKeyProblems,
  jobNotes,
  prepareJob,
  renderBrief,
} from "../src/jobs";
import {
  isAgentEvent,
  jobState,
  jobStateAt,
  runEvent,
  type RunEvent,
} from "../src/runs";
import { readRun, readRuns, record, runFile } from "../src/ledger";
import { runsCommand } from "../src/runs-cli";
import { resolveProject, type SetupJob } from "../src/yaml";
import { memoryHost } from "./support/project-host";

const api = "apiVersion: nodrail.com/v1alpha1";
const RESOURCES = [
  `${api}\nkind: Agent\nmetadata: { name: lead }`,
  `${api}\nkind: Agent\nmetadata: { name: dev }`,
  `${api}\nkind: Team\nmetadata: { name: crew }\nspec: { entry: lead, members: [lead, dev] }`,
  `${api}\nkind: Team\nmetadata: { name: other }\nspec: { entry: dev, members: [dev] }`,
].join("\n---\n");

const JOB = {
  on: [{ manual: {} }],
  runs_on: "local",
  agent: "lead",
  host: "claude-code",
  brief: { template: "Fix {{ event.issue.title }}" },
};

/** The first thing wrong with nodrail.yaml's jobs, as the resolver says it. */
function manifestProblem(jobs: unknown) {
  const parsed = projectManifest.safeParse({
    kind: "nodrail.project/v1",
    jobs,
  });
  return parsed.success ? null : invalidField(parsed.error.issues);
}

describe("the jobs: declaration", () => {
  test("is a setup field the contracts grammar lets through", () => {
    expect(Object.keys(setupFields)).toContain("jobs");
    expect(SETUP_KEYS).toContain("jobs");
  });

  test("a whole job parses, with its default timeout", () => {
    const parsed = projectManifest.parse({
      kind: "nodrail.project/v1",
      jobs: {
        "fix-issue": {
          ...JOB,
          on: [
            { github: { issues: ["labeled"], issue_comment: ["created"] } },
            { schedule: { cron: "0 6 * * 1" } },
            { manual: {} },
          ],
          brief: {
            template: "Fix {{ event.issue.title }} ({{ job.trigger }})",
            fields: { issue: "{{ event.issue.number }}" },
          },
          secrets: ["ANTHROPIC_API_KEY"],
          retry: { max: 1, on: ["failed", "timed_out"] },
        },
      },
    });
    expect(parsed.jobs?.["fix-issue"]?.timeout_minutes).toBe(60);
  });

  test.each([
    [{ Fix: JOB }, "jobs.Fix: Invalid key in record"],
    [{ fix: { ...JOB, extra: 1 } }, "jobs.fix.extra: unknown key"],
    [
      { fix: { ...JOB, runs_on: "kubernetes" } },
      "jobs.fix.runs_on: Invalid option",
    ],
    [{ fix: { ...JOB, host: "copilot" } }, "jobs.fix.host: Invalid option"],
    [
      { fix: { ...JOB, team: "crew" } },
      "jobs.fix.agent: Name an agent or a team, not both",
    ],
    [
      { fix: { ...JOB, agent: undefined } },
      "jobs.fix.agent: Name the agent or the team that does the work",
    ],
    [{ fix: { ...JOB, on: [] } }, "jobs.fix.on: Too small"],
    [
      {
        fix: { ...JOB, on: [{ manual: {}, schedule: { cron: "* * * * *" } }] },
      },
      "jobs.fix.on.0: One trigger per entry",
    ],
    [
      { fix: { ...JOB, on: [{ webhook: {} }] } },
      "jobs.fix.on.0.webhook: unknown key",
    ],
    [
      { fix: { ...JOB, on: [{ schedule: { cron: "every day" } }] } },
      "jobs.fix.on.0.schedule.cron: Five cron fields",
    ],
    [
      { fix: { ...JOB, on: [{ github: {} }] } },
      "jobs.fix.on.0.github: Name a GitHub event",
    ],
    [
      { fix: { ...JOB, on: [{ github: { push: ["created"] } }] } },
      "jobs.fix.on.0.github.push: unknown key",
    ],
    [
      { fix: { ...JOB, retry: { max: 4, on: ["failed"] } } },
      "jobs.fix.retry.max: Too big",
    ],
    [
      { fix: { ...JOB, retry: { max: 1, on: ["refused"] } } },
      "jobs.fix.retry.on.0: Invalid option",
    ],
    [
      { fix: { ...JOB, retry: { max: 1, on: ["failed", "failed"] } } },
      "jobs.fix.retry.on: Lists an outcome twice",
    ],
    [
      { fix: { ...JOB, secrets: ["TOKEN=abc"] } },
      "jobs.fix.secrets.0: An environment variable's name",
    ],
    [
      { fix: { ...JOB, timeout_minutes: 0 } },
      "jobs.fix.timeout_minutes: Too small",
    ],
    [
      { fix: { ...JOB, timeout_minutes: 1441 } },
      "jobs.fix.timeout_minutes: Too big",
    ],
    [
      { fix: { ...JOB, brief: { template: "{{ event.title | upper }}" } } },
      "jobs.fix.brief.template: {{ event.title | upper }} isn't a path",
    ],
    [
      { fix: { ...JOB, brief: { template: "{{ secrets.TOKEN }}" } } },
      "jobs.fix.brief.template: {{ secrets.TOKEN }} isn't a path",
    ],
    [
      { fix: { ...JOB, brief: { template: "{{ job.host }}" } } },
      "jobs.fix.brief.template: {{ job.host }}: a job names only job.name and job.trigger",
    ],
    [
      {
        fix: {
          ...JOB,
          brief: { template: "x", fields: { Issue: "{{ event.n }}" } },
        },
      },
      "jobs.fix.brief.fields.Issue: Invalid key in record",
    ],
    [
      {
        fix: {
          ...JOB,
          brief: { template: "x", fields: { issue: "{{ event.n }}{{ x }}" } },
        },
      },
      "jobs.fix.brief.fields.issue: {{ x }} isn't a path",
    ],
  ])("refuses %j, naming the path", (jobs, message) => {
    expect(manifestProblem(jobs)).toContain(
      `The manifest's fields are not valid: ${message}`,
    );
  });
});

/** nodrail.yaml's problems with these jobs, for this setup. */
function problems(
  jobs: Record<string, unknown>,
  setup = "runtime: claude-code\nteam: crew",
  resources = RESOURCES,
) {
  const resolved = resolveProject({
    host: memoryHost({
      "nodrail.yaml": `kind: nodrail.project/v1\nresources: ./team.yaml\n${setup}\njobs: ${JSON.stringify(jobs)}\n`,
      "team.yaml": resources,
    }),
    catalog: [],
  });
  return resolved.problems.map((each) => `${each.ref}: ${each.message}`);
}

describe("a job against the rest of the setup", () => {
  test("names the started team's entry, or the started team, on a host the project sets up", () => {
    expect(
      problems({ fix: JOB, crew: { ...JOB, agent: undefined, team: "crew" } }),
    ).toEqual([]);
  });

  test.each([
    [{ ...JOB, agent: "nobody" }, "No Agent named nobody"],
    [
      { ...JOB, agent: "dev" },
      "A job's session starts as the entry of team crew (lead), not dev: name team: crew, or make dev its entry",
    ],
    [{ ...JOB, agent: undefined, team: "nobody" }, "No Team named nobody"],
    [
      { ...JOB, agent: undefined, team: "other" },
      "Team other isn't the team this project starts (crew); a job runs the started team",
    ],
    [
      { ...JOB, host: "codex" },
      "Its host codex isn't one this project sets up; add it to runtimes",
    ],
  ])("refuses %j", (job, message) => {
    expect(problems({ fix: job })).toEqual([`jobs.fix: ${message}`]);
  });

  test("a project that starts no team runs no agent's job", () => {
    const agents = `${api}\nkind: Agent\nmetadata: { name: lead }`;
    // The setup says it needs a team too; the job says what it needs.
    expect(problems({ fix: JOB }, "runtime: claude-code", agents)).toContain(
      "jobs.fix: A job's session starts as the started team's entry, and this project starts no team: declare a Team with entry: lead",
    );
    expect(
      problems(
        { fix: { ...JOB, agent: undefined, team: "crew" } },
        "runtime: claude-code",
        agents,
      ),
    ).toContain("jobs.fix: No Team named crew");
  });

  test("a project with both hosts can run a job on either", () => {
    expect(
      problems(
        { fix: { ...JOB, host: "codex" } },
        "runtimes: [claude-code, codex]\nteam: crew",
      ),
    ).toEqual([]);
  });

  const job = (fields: Record<string, string>) =>
    ({
      name: "fix",
      ...JOB,
      timeout_minutes: 60,
      brief: { template: "x", fields },
    }) as SetupJob;

  test("each brief field names a declared key that reads an env: source first", () => {
    const keys = {
      issue: { from: ["env:NODRAIL_ISSUE", "branch:([A-Z]+-\\d+)"] },
      ticket: { from: ["branch:([A-Z]+-\\d+)"] },
      repo: { from: ["branch:(x)", "env:REPO_NAME"] },
    };
    expect(jobKeyProblems(job({ issue: "{{ event.n }}" }), keys)).toEqual([]);
    expect(
      jobKeyProblems(
        job({
          customer: "{{ event.c }}",
          ticket: "{{ event.t }}",
          repo: "{{ event.r }}",
          constructor: "{{ event.x }}",
        }),
        keys,
      ),
    ).toEqual([
      "Field customer names no declared key; declare it under keys:",
      "Key ticket reads no env: source, so a job can't give it a value; add env:<VARIABLE> first in its from",
      "Key repo reads branch:(x) before env:REPO_NAME, so the job's value could lose to it; move env:REPO_NAME first in its from",
      // A name every object has is no declared key.
      "Field constructor names no declared key; declare it under keys:",
    ]);
    expect(jobKeyProblems(job({ issue: "{{ event.n }}" }), undefined)).toEqual([
      "Field issue names no declared key; declare it under keys:",
    ]);
  });

  test("plan says which triggers and runners this nodrail doesn't run", () => {
    const of = (spec: object) =>
      ({ name: "fix", ...JOB, timeout_minutes: 60, ...spec }) as SetupJob;
    expect(jobNotes([of({})])).toEqual([]);
    expect(
      jobNotes([
        of({
          on: [
            { manual: {} },
            { github: { issues: ["labeled"] } },
            { schedule: { cron: "0 6 * * 1" } },
          ],
        }),
        of({ name: "nightly", runs_on: "github-actions" }),
      ]),
    ).toEqual([
      "Job fix: its github trigger needs runs_on: github-actions; here only nodrail job run starts it.",
      "Job fix: its schedule trigger needs runs_on: github-actions; here only nodrail job run starts it.",
      "Job nightly runs on github-actions, which this nodrail doesn't set up yet; nodrail job run refuses it.",
    ]);
  });
});

const scope = (event: unknown) => ({
  event,
  job: { name: "fix", trigger: "manual" },
});

describe("the brief", () => {
  test("is the template with each path's value, numbers and booleans as text", () => {
    expect(
      renderBrief(
        "Fix #{{event.issue.number}}: {{ event.issue.title }}\n{{ event.labels.0.name }} {{ event.draft }} by {{ job.name }} ({{ job.trigger }})",
        scope({
          issue: { number: 42, title: "Login fails" },
          labels: [{ name: "agent" }],
          draft: false,
        }),
      ),
    ).toBe("Fix #42: Login fails\nagent false by fix (manual)");
  });

  test("never reads a value as a template: what a value holds stays text", () => {
    const event = {
      title: "{{ job.name }} {{ event.secret }}",
      body: "}}{{",
      secret: "do not show",
    };
    expect(
      renderBrief("{{ event.title }}|{{ event.body }}", scope(event)),
    ).toBe("{{ job.name }} {{ event.secret }}|}}{{");
  });

  test("drops control characters and keeps line breaks and tabs", () => {
    expect(
      renderBrief(
        "{{ event.body }}",
        scope({ body: "a\r\nb\u001b[2Jc\u0007\td\u009b\ufeffe" }),
      ),
    ).toBe("a\nb[2Jc\tde");
  });

  test("drops what reorders or hides text: bidi overrides and isolates, tag characters", () => {
    const hidden = String.fromCodePoint(0xe0041, 0xe0062, 0xe007f);
    expect(
      renderBrief(
        "{{ event.body }}",
        scope({
          body: "ok\u202e}}gnp.exe\u202c \u2066x\u2069" + hidden + " 😀",
        }),
      ),
    ).toBe("ok}}gnp.exe x 😀");
  });

  test("never cuts a character in two", () => {
    const body = `${"x".repeat(MAX_BRIEF_VALUE - 1)}😀tail`;
    const text = renderBrief("{{ event.body }}", scope({ body }));
    expect(text).toBe(
      `${"x".repeat(MAX_BRIEF_VALUE - 1)}\n[cut: 6 more characters]`,
    );
    // No high surrogate left without its pair.
    expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  test("a path that leads nowhere, or to something that isn't text, is an error", () => {
    const fill = (template: string, event: unknown) => () =>
      renderBrief(template, scope(event));
    expect(fill("{{ event.issue.title }}", {})).toThrow(
      new BriefError("{{ event.issue.title }} names nothing in the event"),
    );
    expect(fill("{{ event.issue }}", { issue: { title: "x" } })).toThrow(
      "{{ event.issue }} is an object, not text, a number or true/false",
    );
    expect(fill("{{ event.labels }}", { labels: [] })).toThrow("is a list");
    expect(fill("{{ event.body }}", { body: null })).toThrow("is null");
    expect(fill("{{ event.labels.x }}", { labels: ["a"] })).toThrow(
      "names nothing",
    );
    // Only the event's own fields: nothing it inherits.
    expect(fill("{{ event.constructor }}", {})).toThrow("names nothing");
    expect(fill("{{ event.title.length }}", { title: "abc" })).toThrow(
      "names nothing",
    );
    expect(fill("{{ event.a b }}", {})).toThrow("isn't a path");
  });

  test("each value is cut at its cap, and a brief over its own cap is refused", () => {
    const long = "x".repeat(MAX_BRIEF_VALUE + 5);
    expect(renderBrief("{{ event.body }}", scope({ body: long }))).toBe(
      `${"x".repeat(MAX_BRIEF_VALUE)}\n[cut: 5 more characters]`,
    );
    const many = "{{ event.body }}".repeat(
      Math.ceil(MAX_BRIEF / MAX_BRIEF_VALUE) + 1,
    );
    expect(() => renderBrief(many, scope({ body: long }))).toThrow(
      `at most ${MAX_BRIEF} go to the host`,
    );
  });
});

describe("one run of a job", () => {
  const keys = {
    issue: { from: ["env:NODRAIL_ISSUE"], pattern: "[A-Z]+-\\d+" },
    repo: { from: ["env:REPO_NAME", "branch:(x)"] },
    scope: { from: ["env:SCOPE"] },
  };
  const job = (fields?: Record<string, string>) =>
    ({
      name: "fix",
      ...JOB,
      timeout_minutes: 60,
      brief: { template: "Fix {{ event.key }}", ...(fields ? { fields } : {}) },
    }) as SetupJob;

  test("is named by its key values in field order, and sets each key's env: source", () => {
    expect(
      prepareJob(
        job({ issue: "{{ event.key }}", repo: " {{ event.repo }} " }),
        scope({ key: "ENG-7", repo: "widgets" }),
        keys,
        "unused",
      ),
    ).toEqual({
      run: "job:fix:ENG-7:widgets",
      brief: "Fix ENG-7",
      keys: { issue: "ENG-7", repo: "widgets" },
      sources: { issue: "env:NODRAIL_ISSUE", repo: "env:REPO_NAME" },
      env: { NODRAIL_ISSUE: "ENG-7", REPO_NAME: "widgets" },
    });
  });

  test("without fields, by the id it is given", () => {
    expect(prepareJob(job(), scope({ key: "x" }), keys, "4f2a").run).toBe(
      "job:fix:4f2a",
    );
  });

  test.each([
    ["ENG 7", 'Field issue is "ENG 7", not a value for key issue'],
    ["eng-7", "matching [A-Z]+-\\d+"],
    ["ENG-7/../x", "not a value for key issue"],
  ])("refuses %j as a key value", (value, message) => {
    expect(() =>
      prepareJob(
        job({ issue: "{{ event.key }}" }),
        scope({ key: value }),
        keys,
        "id",
      ),
    ).toThrow(message);
  });

  test("a value holding ':', which separates the run's values, is refused", () => {
    expect(() =>
      prepareJob(
        job({ scope: "{{ event.key }}" }),
        scope({ key: "a:b" }),
        keys,
        "id",
      ),
    ).toThrow(
      `Field scope is "a:b"; a job's field value can't hold ':', which separates them in its run`,
    );
  });

  test("a field named as an object's own property is no key", () => {
    expect(() =>
      prepareJob(
        job({ constructor: "{{ event.key }}" }),
        scope({ key: "A-1" }),
        keys,
        "id",
      ),
    ).toThrow("Field constructor names no declared key");
  });

  test("a field whose key can't be set is refused", () => {
    expect(() =>
      prepareJob(
        job({ ticket: "{{ event.key }}" }),
        scope({ key: "A-1" }),
        keys,
        "id",
      ),
    ).toThrow("Field ticket names no declared key");
  });
});

describe("the run's lifecycle", () => {
  const at = "2026-12-07T10:00:00.000Z";
  const started = (attempt = 1, invocation = "aaaa0001"): RunEvent => ({
    type: "run.started",
    at,
    job: "fix",
    trigger: "manual",
    invocation,
    attempt,
  });
  const finished = (outcome: string, attempt = 1, invocation = "aaaa0001") =>
    runEvent.parse({
      type: "run.finished",
      at,
      job: "fix",
      invocation,
      attempt,
      outcome,
      exit_code: null,
    });
  // Only where it falls counts here, not what it holds.
  const step = {
    type: "step.finished",
    step: "s1",
    agent: "lead",
    at,
  } as unknown as RunEvent;

  test("starts, finishes and limits are the run's own, never an agent's", () => {
    expect(runEvent.parse(started())).toEqual(started());
    expect(isAgentEvent(started())).toBe(false);
    expect(isAgentEvent(finished("failed"))).toBe(false);
    const limited = runEvent.parse({ type: "run.limited", at, limit: "solo" });
    expect(isAgentEvent(limited)).toBe(false);
    expect(finished("not_started").type).toBe("run.finished");
    expect(() => finished("cancelled")).toThrow();
    expect(() =>
      runEvent.parse({ ...started(), trigger: "webhook" }),
    ).toThrow();
    expect(() => runEvent.parse({ ...started(), invocation: "x" })).toThrow();
  });

  test("the run's job stands where its latest attempt says", () => {
    expect(jobState([])).toBeNull();
    expect(jobState([started()])).toEqual({
      job: "fix",
      attempt: 1,
      outcome: "running",
    });
    expect(
      jobState([
        started(),
        finished("timed_out"),
        started(2),
        finished("succeeded", 2),
      ]),
    ).toEqual({ job: "fix", attempt: 2, outcome: "succeeded" });
  });

  test("an attempt left past its deadline is unknown, and the newest attempt stands", () => {
    const now = new Date("2026-12-07T12:00:00.000Z");
    const orphan = { ...started(1), deadline: "2026-12-07T11:00:00.000Z" };
    expect(jobState([orphan], now)).toEqual({
      job: "fix",
      attempt: 1,
      outcome: "unknown",
    });
    // A later invocation's end isn't hidden by the orphan.
    expect(jobState([orphan, finished("refused", 1, "bbbb0002")], now)).toEqual(
      { job: "fix", attempt: 1, outcome: "refused" },
    );
    expect(
      jobState(
        [orphan, started(1, "cccc0003"), finished("succeeded", 1, "cccc0003")],
        now,
      ),
    ).toEqual({ job: "fix", attempt: 1, outcome: "succeeded" });
    // Before its deadline it runs.
    expect(
      jobState([orphan], new Date("2026-12-07T10:30:00.000Z"))?.outcome,
    ).toBe("running");
  });

  test("a start a preview build wrote, with no invocation, is still read", () => {
    const { invocation: _, ...old } = started() as { invocation?: string };
    const parsed = runEvent.parse(old);
    expect(jobState([parsed])?.outcome).toBe("running");
  });

  test("another invocation's refusal never hides an attempt that runs", () => {
    const events = [started(1, "aaaa0001"), finished("refused", 1, "bbbb0002")];
    expect(jobState(events)).toEqual({
      job: "fix",
      attempt: 1,
      outcome: "running",
    });
    expect(jobState([...events, finished("succeeded")])).toEqual({
      job: "fix",
      attempt: 1,
      outcome: "succeeded",
    });
  });

  test("a step is listed with the attempt it ran in, and that attempt's end", () => {
    const events = [
      started(1),
      step,
      finished("timed_out"),
      started(2),
      finished("refused", 1, "bbbb0002"),
      { ...step, step: "s2" } as RunEvent,
      finished("succeeded", 2),
      { ...step, step: "s3" } as RunEvent,
    ];
    expect(jobStateAt(events, 1)).toEqual({
      job: "fix",
      attempt: 1,
      outcome: "timed_out",
    });
    expect(jobStateAt(events, 5)).toEqual({
      job: "fix",
      attempt: 2,
      outcome: "succeeded",
    });
    expect(jobStateAt(events, 7)).toBeNull();
  });

  test("the ledger listing says each, and the run's job and outcome", () => {
    const ledger = mkdtempSync(join(tmpdir(), "nodrail-job-ledger-"));
    for (const event of [
      started(),
      finished("timed_out"),
      started(2),
      runEvent.parse({ type: "run.limited", at, limit: "solo" }),
      { ...finished("refused", 2), exit_code: 0 },
    ])
      record(ledger, "job:fix:ENG-1", event);
    const lines: string[] = [];
    const out = { log: (text: string) => lines.push(text), error: () => {} };
    const env = { NODRAIL_LEDGER: ledger };
    expect(runsCommand(["show", "job:fix:ENG-1"], out, env)).toBe(0);
    expect(lines.slice(1).map((line) => line.slice(20))).toEqual([
      "job fix started (manual, invocation aaaa0001, attempt 1)",
      "job fix timed out (invocation aaaa0001, attempt 1)",
      "job fix started (manual, invocation aaaa0001, attempt 2)",
      "a call was refused by run limit solo, so its attempt ends refused",
      "job fix refused (invocation aaaa0001, attempt 2, exit 0)",
    ]);
    lines.length = 0;
    expect(runsCommand(["list"], out, env)).toBe(0);
    expect(lines).toEqual([
      "job:fix:ENG-1  job fix refused, 0 steps, 5 events, last 2026-12-07 10:00",
    ]);
  });

  test("a listing reports a run file it can't read and lists the others", () => {
    const ledger = mkdtempSync(join(tmpdir(), "nodrail-bad-ledger-"));
    record(ledger, "good", started());
    record(ledger, "bad", started());
    appendFileSync(runFile(ledger, "bad"), "not json\n");
    expect(() => readRuns(ledger)).toThrow("can't be read");
    const skipped: string[] = [];
    expect(
      readRuns(ledger, (file) => skipped.push(file)).map((each) => each.run),
    ).toEqual(["good"]);
    expect(skipped).toEqual([runFile(ledger, "bad")]);
  });

  test("a reader skips run events a later nodrail added, and nothing else", () => {
    const ledger = mkdtempSync(join(tmpdir(), "nodrail-later-ledger-"));
    record(ledger, "r", started());
    const file = runFile(ledger, "r");
    const line = (event: object) => `${JSON.stringify({ run: "r", event })}\n`;
    appendFileSync(file, line({ type: "run.paused", at, by: "someone" }));
    appendFileSync(file, line(finished("succeeded")));
    expect(readRun(ledger, "r").map((event) => event.type)).toEqual([
      "run.started",
      "run.finished",
    ]);
    // A known type that doesn't parse, or an unknown one outside run.*, is a hole.
    appendFileSync(file, line({ type: "run.started", at }));
    expect(() => readRun(ledger, "r")).toThrow("can't be read");
    const other = mkdtempSync(join(tmpdir(), "nodrail-later-ledger-"));
    record(other, "r", started());
    appendFileSync(runFile(other, "r"), line({ type: "step.paused", at }));
    expect(() => readRun(other, "r")).toThrow("can't be read");
  });
});

describe("the leases on one key's value", () => {
  test("are read without changing the store, oldest first", () => {
    const directory = mkdtempSync(join(tmpdir(), "nodrail-holders-"));
    mkdirSync(directory, { recursive: true });
    const digest = (text: string) =>
      createHash("sha256").update(text).digest("hex");
    const now = new Date("2026-12-07T10:10:00.000Z");
    const lease = (
      session: string,
      value: string,
      seen: string,
      extra = {},
    ) => ({
      limit: "solo",
      value: digest(value),
      session: session.repeat(32),
      run: `run-${session}`,
      started_at: "2026-12-07T10:00:00.000Z",
      seen_at: seen,
      ...extra,
    });
    const leases = [
      lease("b", "ENG-1", "2026-12-07T10:09:00.000Z"),
      lease("a", "ENG-1", "2026-12-07T10:08:00.000Z", {
        started_at: "2026-12-07T09:59:00.000Z",
      }),
      lease("a", "ENG-1", "2026-12-07T10:08:00.000Z"),
      // Expired, another value, a dispatch's.
      lease("c", "ENG-1", "2026-12-07T09:00:00.000Z"),
      lease("d", "ENG-2", "2026-12-07T10:09:00.000Z"),
      lease("e", "ENG-1", "2026-12-07T10:09:00.000Z", { call: digest("call") }),
    ];
    const file = join(directory, "leases.json");
    writeFileSync(file, JSON.stringify({ leases }));
    const on = (limit: string, value: string) =>
      listLeases(directory, now, { limit, value }).map(
        (each) =>
          `${each.session.slice(0, 1)} ${each.holds}${each.expired ? " expired" : ""} ${each.started_at.slice(11, 16)}`,
      );
    expect(on("solo", "ENG-1")).toEqual([
      "a session 09:59",
      "b session 10:00",
      "a session 10:00",
      "c session expired 10:00",
      "e dispatch 10:00",
    ]);
    expect(on("other", "ENG-1")).toEqual([]);
    expect(listLeases(directory, now)).toHaveLength(6);
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify({ leases }));
  });
});
