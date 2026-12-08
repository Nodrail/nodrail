// Job runs (J3): a declared job's attempts starting and ending, from a
// connected host with its credential, or from the job's own GitHub Actions
// workflow with its OIDC token (a local test issuer here, never a real
// GitHub token) from a verifier an admin let send them. The same event
// again is one row; the runs list shows and filters each run's job and how
// its newest attempt stands; Insights counts each job's outcomes.
import { randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { describe, expect, test, vi } from "vitest";
import { POST as actionsRoute } from "@/app/api/v1/runs/lifecycle/route";
import { POST as runtimeRoute } from "@/app/api/v1/runtime/runs/lifecycle/route";
import {
  MAX_ATTEMPT_INPUTS,
  MAX_INPUT_STEP_ID,
  MAX_INPUT_STEPS,
  MAX_LIFECYCLE_BODY_BYTES,
} from "@/contracts/v1/job-lifecycle";
import { MAX_RUNTIME_BODY_BYTES } from "@/contracts/v1/runtime";
import { JobAttempts9999997600000 } from "@/server/db/migrations/9999997600000-JobAttempts";
import {
  asSystem,
  readWorkspace,
  withRuntime,
  withWorkspace,
} from "@/server/db/context";
import { applyRetention } from "@/server/maintenance/retention";
import { EvidenceError } from "@/server/modules/evidence/errors";
import {
  createVerifier,
  updateVerifier,
} from "@/server/modules/evidence/verifiers";
import { LifecycleError } from "@/server/modules/job-runs/errors";
import {
  ingestLifecycle,
  recordLifecycle,
  workflowInvocation,
} from "@/server/modules/job-runs/ingest";
import { trustedVerifiers } from "@/server/modules/evidence/ingest";
import { jobInsights } from "@/server/modules/job-runs/reads";
import { OutcomeError } from "@/server/modules/outcomes/errors";
import { getRun, listRuns } from "@/server/modules/runs";
import { publishIntendedRevision } from "@/server/modules/inventory";
import { createWebhook } from "@/server/modules/webhooks";
import { lifecycleItem } from "@nodrail/sdk/ledger";
import { forServer } from "@nodrail/sdk/command-line";
import { CONTROL_PLANE_FEATURES } from "@nodrail/sdk/protocol";
import { recordStep } from "@/server/modules/runs/steps";
import {
  actionsClaims,
  ciPost,
  jwt,
  REPOSITORY,
  REPOSITORY_ID,
  refusesMalformed,
  WORKFLOW,
  useIssuer,
} from "./oidc-issuer";
import { pr, submitter } from "./outcomes-world";
import {
  addMember,
  admin,
  createAgent,
  createWorkspace,
  issueToken,
  useDatabase,
  type TestWorkspace,
} from "./world";
import {
  backendTestDatabase,
  revertMigrationsThrough,
  withMigrationScratch,
} from "../support/local-stack";

useDatabase();
const issuer = useIssuer();

const ENV = "development";
const JOB = "fix-issue";
const RUN = `job:${JOB}:ENG-7`;
const JOB_WORKFLOW = `${REPOSITORY}/.github/workflows/nodrail-job-${JOB}.yml@refs/heads/main`;

const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

type Event = Record<string, unknown>;

const started = (overrides: Event = {}): Event => ({
  event: "started",
  job: JOB,
  trigger: "manual",
  runner: "local",
  invocation: "0a1b2c3d",
  attempt: 1,
  at: minutesAgo(2),
  deadline: minutesAgo(-60),
  ...overrides,
});

const finished = (overrides: Event = {}): Event => ({
  event: "finished",
  job: JOB,
  trigger: "manual",
  runner: "local",
  invocation: "0a1b2c3d",
  attempt: 1,
  at: minutesAgo(1),
  outcome: "failed",
  exit_code: 2,
  ...overrides,
});

/** What a connected host sends, with its credential. */
const record = (token: string, lifecycle: Event, run: Event = {}) =>
  withRuntime(token, "actions:submit", (context) =>
    recordLifecycle(context, { run: { key: RUN, ...run }, lifecycle }),
  );

/** The refusal's code, or "recorded". */
async function outcomeOf(promise: Promise<unknown>) {
  try {
    await promise;
    return "recorded";
  } catch (error) {
    if (
      error instanceof LifecycleError ||
      error instanceof EvidenceError ||
      error instanceof OutcomeError
    )
      return error.code;
    return (error as { code?: string }).code ?? String(error);
  }
}

async function connected() {
  const w = await createWorkspace();
  const bot = await createAgent(w, "bot");
  return { w, bot, token: await issueToken(w, bot) };
}

const runs = (w: TestWorkspace, query: Record<string, unknown> = {}) =>
  withWorkspace(w.owner, w.id, (context) => listRuns(context, ENV, query));

const attempts = (w: TestWorkspace) =>
  admin.query(
    `SELECT job, trigger, runner, invocation, attempt, outcome, exit_code,
            outcome_basis,
            started_at IS NOT NULL AS started, installation_id IS NOT NULL AS host,
            github_repository, github_run_id, github_run_attempt
     FROM nodrail.run_attempts WHERE workspace_id = $1
     ORDER BY attempt, invocation`,
    [w.id],
  );

describe("from a connected host", () => {
  test("a start makes the run, which runs, then ends as its attempt did", async () => {
    const { w, token } = await connected();
    // Only keys the live policy shares are kept: it has none here.
    await record(token, started(), { keys: { issue: "ENG-7" } });
    let [run] = (await runs(w)).runs;
    expect(run).toMatchObject({
      key: RUN,
      keys: {},
      status: "running",
      job: { name: JOB, trigger: "manual", outcome: null },
    });
    expect(run!.job!.attempts).toHaveLength(1);

    await record(token, finished());
    [run] = (await runs(w)).runs;
    expect(run).toMatchObject({ status: "failed" });
    expect(run!.job!.attempts[0]).toMatchObject({
      invocation: "0a1b2c3d",
      attempt: 1,
      runner: "local",
      outcome: "failed",
      exitCode: 2,
      github: null,
    });
    expect(run!.job!.attempts[0]!.startedAt).toMatch(/Z$/);
  });

  test("the same event twice is one row; another end is refused", async () => {
    const { w, token } = await connected();
    await record(token, started());
    await record(token, started());
    await record(token, finished());
    await record(token, finished());
    expect(await attempts(w)).toHaveLength(1);
    expect(
      await outcomeOf(record(token, finished({ outcome: "succeeded" }))),
    ).toBe("IDEMPOTENCY_CONFLICT");
    expect(await outcomeOf(record(token, started({ runner: "command" })))).toBe(
      "IDEMPOTENCY_CONFLICT",
    );
    expect(await attempts(w)).toMatchObject([
      { outcome: "failed", exit_code: 2 },
    ]);
  });

  test("a retry is a second attempt; the run stands as the newest", async () => {
    const { w, token } = await connected();
    await record(token, started());
    await record(token, finished({ outcome: "timed_out", exit_code: null }));
    await record(token, started({ attempt: 2, at: minutesAgo(0.5) }));
    await record(
      token,
      finished({
        attempt: 2,
        at: minutesAgo(0.2),
        outcome: "succeeded",
        exit_code: 0,
      }),
    );
    const detail = await withWorkspace(w.owner, w.id, async (context) =>
      getRun(context, ENV, (await listRuns(context, ENV)).runs[0]!.id),
    );
    expect(detail.status).toBe("succeeded");
    expect(
      detail.job!.attempts.map(({ attempt, outcome }) => [attempt, outcome]),
    ).toEqual([
      [2, "succeeded"],
      [1, "timed_out"],
    ]);
  });

  test("an end without a start, and an attempt left past its deadline", async () => {
    const { w, token } = await connected();
    await record(token, finished({ outcome: "refused", exit_code: null }), {});
    await withRuntime(token, "actions:submit", (context) =>
      recordLifecycle(context, {
        run: { key: `job:${JOB}:ENG-8` },
        lifecycle: started({ at: minutesAgo(120), deadline: minutesAgo(60) }),
      }),
    );
    const listed = (await runs(w)).runs;
    expect(
      Object.fromEntries(listed.map((run) => [run.key, run.status])),
    ).toEqual({ [RUN]: "refused", [`job:${JOB}:ENG-8`]: "unknown" });
    expect(await attempts(w)).toContainEqual(
      expect.objectContaining({ outcome: "refused", started: false }),
    );
  });

  test("the list filters by job and by how its newest attempt stands", async () => {
    const { w, token } = await connected();
    await record(token, started());
    await record(token, finished({ outcome: "succeeded", exit_code: 0 }));
    const other = { key: "job:tidy:3f0c9a1b" };
    await withRuntime(token, "actions:submit", (context) =>
      recordLifecycle(context, {
        run: other,
        lifecycle: started({ job: "tidy", invocation: "11111111" }),
      }),
    );
    const keys = async (query: Record<string, unknown>) =>
      (await runs(w, query)).runs.map((run) => run.key).sort();
    expect(await keys({})).toEqual([RUN, other.key].sort());
    expect(await keys({ job: "tidy" })).toEqual([other.key]);
    expect(await keys({ job_outcome: "succeeded" })).toEqual([RUN]);
    expect(await keys({ job: "tidy", job_outcome: "succeeded" })).toEqual([]);
  });

  test("refuses a run that isn't its job's, a time from the future or long ago", async () => {
    const { token } = await connected();
    for (const [lifecycle, run] of [
      [started(), { key: "job:other:ENG-7" }],
      [started({ at: minutesAgo(-30) }), {}],
      [started({ at: minutesAgo(8 * 1440) }), {}],
      [started({ deadline: minutesAgo(10) }), {}],
      [started({ brief: "Fix it" }), {}],
      [finished({ outcome: "unknown" }), {}],
    ] as const)
      expect(await outcomeOf(record(token, lifecycle, run))).toBe(
        "INVALID_INPUT",
      );
  });

  test("the route takes the credential and the hook's item as the SDK builds it", async () => {
    const { w, token } = await connected();
    const item = lifecycleItem(
      RUN,
      {
        type: "run.started",
        at: minutesAgo(1),
        job: JOB,
        trigger: "github",
        invocation: "abcdef01",
        attempt: 1,
        token: "f".repeat(64),
        deadline: minutesAgo(-61),
      },
      { runner: "command", trigger: "github", keys: { issue: "ENG-7" } },
    );
    // The token's digest proves a session only in the ledger: never sent.
    expect(JSON.stringify(item)).not.toContain("f".repeat(64));
    const answer = await runtimeRoute(
      new NextRequest(
        "https://control.example.test/api/v1/runtime/runs/lifecycle",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(item),
        },
      ),
      { params: Promise.resolve({}) },
    );
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ recorded: true });
    expect(await attempts(w)).toMatchObject([
      { trigger: "github", runner: "command", host: true },
    ]);
  });

  test("a start's inputs are kept as ids, and each step links to its run here", async () => {
    const { w, token } = await connected();
    // A run this installation reported: the steps of an input name it.
    await withRuntime(token, "actions:submit", (context) =>
      recordStep(context, {
        run: { key: "feat/source" },
        step: { id: "qa-1", agent: "qa" },
        event: "started",
      }),
    );
    const item = lifecycleItem(
      RUN,
      {
        type: "run.started",
        at: minutesAgo(1),
        job: JOB,
        trigger: "manual",
        invocation: "abcdef02",
        attempt: 1,
        deadline: minutesAgo(-61),
        inputs: [
          {
            name: "lessons",
            query: "held-gates",
            digest: `sha256:${"3".repeat(64)}`,
            source: "local",
            count: 2,
            steps: [
              { run: "feat/source", step: "qa-1" },
              { run: "feat/elsewhere", step: "qa-9" },
            ],
          },
        ],
      },
      { runner: "local", trigger: "manual" },
    );
    // Runs go by their ref, never by name.
    expect(JSON.stringify(item)).not.toContain("feat/source");
    // A control plane that doesn't read run.inputs gets the start without them.
    const bare = forServer(item!, new Set(["run.lifecycle"]));
    expect(bare.lifecycle).not.toHaveProperty("inputs");
    await withRuntime(token, "actions:submit", (context) =>
      recordLifecycle(
        context,
        forServer(item!, new Set(CONTROL_PLANE_FEATURES)),
      ),
    );
    const [run] = (await runs(w, { job: JOB })).runs;
    const [source] = (await runs(w, { q: "feat/source" })).runs;
    const page = (id: string) =>
      withWorkspace(w.owner, w.id, (context) => getRun(context, ENV, id));
    // The list and the run's own read alike.
    expect(run!.job!.attempts[0]!.inputs).toEqual(
      (await page(run!.id)).job!.attempts[0]!.inputs,
    );
    expect(run!.job!.attempts[0]!.inputs).toEqual([
      {
        name: "lessons",
        query: "held-gates",
        // The query's digest as read: another digest is another query.
        digest: `sha256:${"3".repeat(64)}`,
        source: "local",
        count: 2,
        steps: [
          { step: "qa-1", runId: source!.id },
          { step: "qa-9", runId: null },
        ],
      },
    ]);
    const [kept]: { inputs: unknown }[] = await admin.query(
      `SELECT inputs FROM nodrail.run_attempts WHERE workspace_id = $1`,
      [w.id],
    );
    expect(JSON.stringify(kept!.inputs)).not.toContain("feat/");
    // The end that follows keeps them; one with inputs is refused.
    await record(token, finished({ invocation: "abcdef02" }));
    expect((await page(run!.id)).job!.attempts[0]!.inputs).toHaveLength(1);
    expect(
      await outcomeOf(
        record(token, finished({ invocation: "abcdef03", inputs: [] })),
      ),
    ).toBe("INVALID_INPUT");
  });

  test("the most a start can name fits what the column keeps", async () => {
    const { w, token } = await connected();
    // Random text compresses least: the largest the column ever stores.
    const noise = (length: number) =>
      randomBytes(length).toString("base64url").slice(0, length);
    const inputs = Array.from({ length: MAX_ATTEMPT_INPUTS }, (_, index) => ({
      name: `i${index}${"x".repeat(30)}`,
      query: `q${index}${"y".repeat(61)}`,
      digest: `sha256:${"3".repeat(64)}`,
      source: "local" as const,
      count: 1_000_000,
      steps: Array.from({ length: MAX_INPUT_STEPS }, () => ({
        run: randomBytes(16).toString("hex"),
        step: noise(MAX_INPUT_STEP_ID),
      })),
    }));
    const start = (invocation: string) =>
      forServer(
        lifecycleItem(
          RUN,
          {
            type: "run.started",
            at: minutesAgo(1),
            job: JOB,
            trigger: "manual",
            invocation,
            attempt: 1,
            deadline: minutesAgo(-61),
            inputs,
          },
          { runner: "local", trigger: "manual" },
        )!,
        new Set(CONTROL_PLANE_FEATURES),
      );
    const item = start("abcdef04");
    expect(JSON.stringify(item).length).toBeLessThan(MAX_RUNTIME_BODY_BYTES);
    await withRuntime(token, "actions:submit", (context) =>
      recordLifecycle(context, item),
    );
    const [kept]: { size: number }[] = await admin.query(
      `SELECT pg_column_size(inputs) AS size FROM nodrail.run_attempts
       WHERE workspace_id = $1 AND invocation = 'abcdef04'`,
      [w.id],
    );
    // Kept whole, with room to spare under the 32 KiB check.
    expect(kept!.size).toBeLessThan(32_768 - 2_048);
    // One step id longer is refused before it reaches the column.
    const longer = start("abcdef05") as {
      lifecycle: { inputs: typeof inputs };
    };
    longer.lifecycle.inputs[0]!.steps[0]!.step = noise(MAX_INPUT_STEP_ID + 1);
    await expect(
      withRuntime(token, "actions:submit", (context) =>
        recordLifecycle(context, longer),
      ),
    ).rejects.toThrow("INVALID_INPUT");
  });

  test("a member who sees some agents sees only their runs' attempts", async () => {
    const { w, token } = await connected();
    await record(token, started());
    const member = await addMember(w, "viewer");
    const seen = await readWorkspace(member, w.id, async (context) => ({
      runs: (await listRuns(context, ENV)).runs.length,
      jobs: (await jobInsights(context, ENV, 7)).jobs.length,
    }));
    expect(seen).toEqual({ runs: 0, jobs: 0 });
  });
});

/** A workspace with a verifier for the job's workflow, letting it send runs unless said. */
async function trustedJob(accepts = true, workflow = JOB_WORKFLOW) {
  const w = await createWorkspace();
  const verifier = await withWorkspace(w.owner, w.id, (context) =>
    createVerifier(context, {
      name: "job-fix-issue",
      repository_id: REPOSITORY_ID,
      repository: REPOSITORY,
      job_workflow_ref: workflow,
      allowed_refs: ["refs/heads/main"],
      environments: [ENV],
    }),
  );
  if (accepts)
    await withWorkspace(w.owner, w.id, (context) =>
      updateVerifier(context, verifier.id, { accepts_runs: true }),
    );
  return { w, verifier };
}

const workflowClaims = (w: TestWorkspace, overrides: Event = {}) =>
  actionsClaims(w.id, {
    job_workflow_ref: JOB_WORKFLOW,
    event_name: "issues",
    run_id: "9001",
    run_attempt: "2",
    ...overrides,
  });

/** What the start's job sends. */
const wStarted = (overrides: Event = {}): Event => ({
  event: "started",
  job: JOB,
  trigger: "github",
  at: minutesAgo(2),
  deadline: minutesAgo(-60),
  ...overrides,
});

/** What the end's job sends: GitHub's result, and the agent job's hints. */
const wFinished = (result: string, hints: Event = {}): Event => ({
  event: "finished",
  job: JOB,
  trigger: "github",
  at: minutesAgo(1),
  result,
  ...hints,
});

const actionsBody = (
  w: TestWorkspace,
  lifecycle: Event,
  overrides: Event = {},
) => ({
  workspace: w.id,
  environment: ENV,
  run: { key: RUN },
  lifecycle,
  ...overrides,
});

const send = (
  w: TestWorkspace,
  lifecycle: Event,
  claims: Event = {},
  body: Event = {},
) =>
  ingestLifecycle(
    jwt(workflowClaims(w, claims)),
    actionsBody(w, lifecycle, body),
    issuer.keys,
  );

describe("from the job's workflow", () => {
  test("an end queues job.attempt.finished for a webhook, and says so", async () => {
    vi.stubEnv(
      "WEBHOOK_SECRETS_KEY",
      "test-only-webhook-secrets-key-0123456789",
    );
    try {
      const { w } = await trustedJob();
      await withWorkspace(w.owner, w.id, async (context) => {
        await createWebhook(context, {
          name: "ops",
          url: "https://hooks.example.com/nodrail",
        });
        await publishIntendedRevision(context, ENV, {
          project_id: "6a1f0c2e-1b3d-4e5f-8a9b-0c1d2e3f4a5b",
          project: "desk",
          revision: "c".repeat(64),
          files: [],
          notifications: [
            {
              name: "jobs",
              event: "job.attempt.finished",
              fields: ["job", "outcome", "runner"],
              webhook: "ops",
            },
          ],
        });
      });
      const ingest = (lifecycle: Event, onQueued: () => void) =>
        ingestLifecycle(
          jwt(workflowClaims(w)),
          actionsBody(w, lifecycle),
          issuer.keys,
          { onQueued },
        );
      let queued = 0;
      const count = () => void (queued += 1);
      await ingest(wStarted(), count);
      expect(queued).toBe(0);
      await ingest(wFinished("failure"), count);
      expect(queued).toBe(1);
      const rows = await admin.query(
        `SELECT kind, payload_safe FROM nodrail.notification_outbox
         WHERE workspace_id = $1 AND channel = 'webhook'`,
        [w.id],
      );
      expect(rows).toMatchObject([
        {
          kind: "job.attempt.finished",
          payload_safe: {
            data: { job: JOB, outcome: "failed", runner: "github-actions" },
          },
        },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("records the attempt with its GitHub run, from the token", async () => {
    const { w } = await trustedJob();
    expect(await send(w, wStarted())).toEqual({ recorded: true });
    expect(await send(w, wFinished("success"))).toEqual({ recorded: true });
    expect(await attempts(w)).toEqual([
      expect.objectContaining({
        runner: "github-actions",
        attempt: 1,
        outcome: "succeeded",
        exit_code: null,
        outcome_basis: "github",
        host: false,
        github_repository: REPOSITORY,
        github_run_id: "9001",
        github_run_attempt: 2,
      }),
    ]);
    // One invocation per GitHub run attempt, from the token.
    const [{ invocation }] = await attempts(w);
    expect(invocation).toBe(workflowInvocation(workflowClaims(w) as never));
    // No host reported yet: the run has no row, the job counts it.
    expect((await runs(w)).runs).toEqual([]);
    const counted = await withWorkspace(w.owner, w.id, (context) =>
      jobInsights(context, ENV, 7),
    );
    expect(counted.jobs).toEqual([
      expect.objectContaining({
        job: JOB,
        attempts: 1,
        running: 0,
        outcomes: expect.objectContaining({ succeeded: 1, failed: 0 }),
      }),
    ]);
  });

  test.each([
    ["success", { outcome: "succeeded", exit_code: 0 }, "succeeded", 0, "hint"],
    // The agent's job can't claim what GitHub's result contradicts.
    [
      "success",
      { outcome: "failed", exit_code: 1 },
      "succeeded",
      null,
      "github",
    ],
    [
      "success",
      { outcome: "succeeded", exit_code: 1 },
      "succeeded",
      null,
      "github",
    ],
    [
      "failure",
      { outcome: "timed_out", exit_code: null },
      "timed_out",
      null,
      "hint",
    ],
    ["failure", { outcome: "refused", exit_code: 3 }, "refused", 3, "hint"],
    [
      "failure",
      { outcome: "succeeded", exit_code: 0 },
      "failed",
      null,
      "github",
    ],
    ["failure", {}, "failed", null, "github"],
    ["cancelled", { outcome: "succeeded" }, "stopped", null, "github"],
    ["cancelled", { outcome: "timed_out" }, "timed_out", null, "hint"],
    ["skipped", { outcome: "succeeded" }, "not_started", null, "github"],
    // A hint that isn't valid is dropped, never GitHub's result with it.
    [
      "failure",
      { outcome: "great", exit_code: 5000 },
      "failed",
      null,
      "github",
    ],
    ["success", { outcome: 7, exit_code: "0" }, "succeeded", null, "github"],
    [
      "failure",
      { outcome: "timed_out", exit_code: 5000 },
      "timed_out",
      null,
      "hint",
    ],
  ] as const)(
    "GitHub's %s with hints %o ends %s (exit %s), from %s",
    async (result, hints, outcome, exit, basis) => {
      const { w } = await trustedJob();
      await send(w, wStarted());
      await send(w, wFinished(result, hints));
      expect(await attempts(w)).toMatchObject([
        { outcome, exit_code: exit, outcome_basis: basis },
      ]);
    },
  );

  test("each GitHub run attempt is its own attempt", async () => {
    const { w } = await trustedJob();
    await send(w, wStarted());
    await send(w, wFinished("failure"));
    await send(w, wStarted(), { run_attempt: "3" });
    await send(w, wFinished("success"), { run_attempt: "3" });
    expect(
      (await attempts(w)).map(
        (row: { github_run_attempt: number; outcome: string }) => [
          row.github_run_attempt,
          row.outcome,
        ],
      ),
    ).toEqual(
      expect.arrayContaining([
        [2, "failed"],
        [3, "succeeded"],
      ]),
    );
  });

  test("shows on the run its host reported, with a link to the GitHub run, and keeps the run's activity current", async () => {
    const { w } = await trustedJob();
    const bot = await createAgent(w, "bot");
    const token = await issueToken(w, bot);
    await send(w, wStarted());
    // The host in the workflow reports: the run has a row.
    await withRuntime(token, "actions:submit", (context) =>
      recordLifecycle(context, {
        run: { key: RUN },
        lifecycle: started({ invocation: "99999999" }),
      }),
    );
    await admin.query(
      `UPDATE nodrail.runs SET last_activity_at = now() - interval '1 hour'
       WHERE workspace_id = $1`,
      [w.id],
    );
    await send(w, wFinished("success"));
    const [run] = (await runs(w)).runs;
    expect(Date.parse(run!.lastActivityAt)).toBeGreaterThan(
      Date.now() - 60_000,
    );
    const fromWorkflow = run!.job!.attempts.find(
      (attempt) => attempt.runner === "github-actions",
    );
    expect(fromWorkflow).toMatchObject({
      outcomeBasis: "github",
      github: {
        repository: REPOSITORY,
        runId: "9001",
        runAttempt: 2,
        url: `https://github.com/${REPOSITORY}/actions/runs/9001/attempts/2`,
      },
    });
  });

  test("the same body again is a retry; another body under one token is a replay", async () => {
    const { w } = await trustedJob();
    const token = jwt(workflowClaims(w));
    const body = actionsBody(w, wStarted());
    await ingestLifecycle(token, body, issuer.keys);
    await ingestLifecycle(token, body, issuer.keys);
    expect(await attempts(w)).toHaveLength(1);
    expect(
      await outcomeOf(
        ingestLifecycle(
          token,
          actionsBody(w, wFinished("success")),
          issuer.keys,
        ),
      ),
    ).toBe("token-replayed");
    expect(await attempts(w)).toMatchObject([{ outcome: null }]);
  });

  test("refuses another job's workflow, another repository, and a verifier not let send runs", async () => {
    const { w } = await trustedJob();
    // The workflow of job tidy can't speak for fix-issue.
    expect(
      await outcomeOf(
        send(w, wStarted(), {
          job_workflow_ref: `${REPOSITORY}/.github/workflows/nodrail-job-tidy.yml@refs/heads/main`,
        }),
      ),
    ).toBe("workflow-mismatch");
    expect(
      await outcomeOf(
        send(w, wStarted(), {
          repository: "evil/ci",
          repository_id: "666",
          job_workflow_ref: `evil/ci/.github/workflows/nodrail-job-${JOB}.yml@refs/heads/main`,
        }),
      ),
    ).toBe("verifier-unknown");
    expect(
      await outcomeOf(send(w, wStarted(), { ref: "refs/heads/feature" })),
    ).toBe("ref-not-allowed");
    expect(
      await outcomeOf(send(w, wStarted(), {}, { environment: "production" })),
    ).toBe("environment-not-allowed");
    expect(
      await outcomeOf(
        send(w, wStarted(), { aud: `https://elsewhere/w/${w.id}` }),
      ),
    ).toBe("audience-mismatch");
    const { w: off } = await trustedJob(false);
    expect(await outcomeOf(send(off, wStarted()))).toBe("runs-not-accepted");
    expect(await attempts(w)).toEqual([]);
  });

  test("a job's name is never another's prefix: a and a-b", async () => {
    const { w } = await trustedJob(
      true,
      `${REPOSITORY}/.github/workflows/nodrail-job-${JOB}-b.yml@refs/heads/main`,
    );
    // The workflow of job fix-issue-b speaks for fix-issue-b only.
    expect(
      await outcomeOf(
        send(w, wStarted(), {
          job_workflow_ref: `${REPOSITORY}/.github/workflows/nodrail-job-${JOB}-b.yml@refs/heads/main`,
        }),
      ),
    ).toBe("workflow-mismatch");
    // A run of fix-issue-b isn't fix-issue's.
    expect(
      await outcomeOf(
        send(w, wStarted({ job: `${JOB}-b` }), {
          job_workflow_ref: `${REPOSITORY}/.github/workflows/nodrail-job-${JOB}-b.yml@refs/heads/main`,
        }),
      ),
    ).toBe("invalid-input");
    expect(
      await outcomeOf(
        send(
          w,
          wStarted({ job: `${JOB}-b` }),
          {
            job_workflow_ref: `${REPOSITORY}/.github/workflows/nodrail-job-${JOB}-b.yml@refs/heads/main`,
          },
          { run: { key: `job:${JOB}-b:ENG-7` } },
        ),
      ),
    ).toBe("recorded");
  });

  test("a GitHub run attempt must be 1 or more, without leading zeros", async () => {
    const { w } = await trustedJob();
    for (const run_attempt of ["0", "01", "123456", "1a"])
      expect(await outcomeOf(send(w, wStarted(), { run_attempt }))).toBe(
        "token-invalid",
      );
    expect(await outcomeOf(send(w, wStarted(), { run_attempt: "99999" }))).toBe(
      "recorded",
    );
  });

  test("refuses another GitHub run's end of the attempt, and a body that isn't one", async () => {
    const { w } = await trustedJob();
    await send(w, wStarted());
    await send(w, wFinished("failure"));
    // The same GitHub run attempt can't end it otherwise.
    expect(await outcomeOf(send(w, wFinished("success")))).toBe("run-mismatch");
    for (const lifecycle of [
      { ...wStarted(), runner: "local" },
      { ...wStarted(), invocation: "0a1b2c3d" },
      wFinished("timed_out"),
      wFinished("success", { brief: "Fix it" }),
    ])
      expect(
        await outcomeOf(
          ingestLifecycle(
            jwt(workflowClaims(w)),
            actionsBody(w, lifecycle),
            issuer.keys,
          ),
        ),
      ).toBe("invalid-input");
  });

  test("the route answers refusals by code", async () => {
    const post = ciPost(actionsRoute, "runs/lifecycle");
    await refusesMalformed(post, MAX_LIFECYCLE_BODY_BYTES);
  });
});

describe("a job workflow vouches for nothing else", () => {
  /** A workspace with verifiers for `workflow`, each with these switches. */
  async function verifiersFor(
    workflow: string,
    switches: { accepts_runs?: boolean; accepts_outcomes?: boolean }[],
  ) {
    const w = await createWorkspace();
    const ids: string[] = [];
    for (const [at, on] of switches.entries()) {
      const verifier = await withWorkspace(w.owner, w.id, (context) =>
        createVerifier(context, {
          name: `verifier-${at}`,
          repository_id: REPOSITORY_ID,
          repository: REPOSITORY,
          job_workflow_ref: workflow,
          allowed_refs: ["refs/heads/main"],
          environments: [ENV],
        }),
      );
      if (Object.keys(on).length)
        await withWorkspace(w.owner, w.id, (context) =>
          updateVerifier(context, verifier.id, on),
        );
      ids.push(verifier.id);
    }
    return { w, ids };
  }

  const outcomes = (w: TestWorkspace, workflow: string) =>
    outcomeOf(submitter(issuer)(w, [pr(1)], { job_workflow_ref: workflow }));
  const evidence = (w: TestWorkspace, workflow: string) =>
    outcomeOf(
      asSystem(w.id, (scope) =>
        trustedVerifiers(
          scope,
          actionsClaims(w.id, { job_workflow_ref: workflow }) as never,
          ENV,
        ),
      ),
    );

  test("by its path alone, whatever its verifiers' switches", async () => {
    const { w } = await verifiersFor(JOB_WORKFLOW, [
      { accepts_outcomes: true },
    ]);
    expect(await outcomes(w, JOB_WORKFLOW)).toBe("job-workflow");
    expect(await evidence(w, JOB_WORKFLOW)).toBe("job-workflow");
  });

  test("two verifiers for one workflow: one sending runs keeps the other from vouching", async () => {
    const { w } = await verifiersFor(WORKFLOW, [
      { accepts_runs: true },
      { accepts_outcomes: true },
    ]);
    expect(await outcomes(w, WORKFLOW)).toBe("job-workflow");
    expect(await evidence(w, WORKFLOW)).toBe("job-workflow");
  });

  test("turning a verifier's runs on refuses its outcomes; off, they come again", async () => {
    const { w, ids } = await verifiersFor(WORKFLOW, [
      { accepts_outcomes: true },
    ]);
    expect(await outcomes(w, WORKFLOW)).toBe("recorded");
    await withWorkspace(w.owner, w.id, (context) =>
      updateVerifier(context, ids[0]!, { accepts_runs: true }),
    );
    expect(await outcomes(w, WORKFLOW)).toBe("job-workflow");
    await withWorkspace(w.owner, w.id, (context) =>
      updateVerifier(context, ids[0]!, { accepts_runs: false }),
    );
    expect(await outcomes(w, WORKFLOW)).toBe("recorded");
  });
});

describe("the job filter", () => {
  test("listRuns reads run keys from the attempts by an index, not every run's newest attempt", async () => {
    const { w, token } = await connected();
    for (let n = 0; n < 20; n++)
      await record(token, started({ invocation: `0a1b2c${n + 10}` }), {
        key: `${RUN}-${n}`,
      });
    await admin.query("ANALYZE nodrail.run_attempts");
    let plan = "";
    await withWorkspace(w.owner, w.id, async (context) => {
      await context.manager.query("SET LOCAL enable_seqscan = off");
      // listRuns' own query, explained instead of run.
      const manager = Object.create(context.manager) as typeof context.manager;
      manager.query = (async (sql: string, parameters?: unknown[]) => {
        if (!sql.includes("ORDER BY r.last_activity_at DESC"))
          return context.manager.query(sql, parameters);
        const rows: { "QUERY PLAN": string }[] = await context.manager.query(
          `EXPLAIN ${sql}`,
          parameters,
        );
        plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
        return [];
      }) as typeof manager.query;
      await listRuns({ ...context, manager }, ENV, { job: JOB });
    });
    // run_attempts_by_job and run_attempts_by_run both serve it; which one
    // the planner takes depends on statistics. What matters is an index.
    expect(plan).toMatch(
      /(Bitmap )?Index (Only )?Scan (using|on) run_attempts_by_(job|run)\b/,
    );
    expect(plan).not.toMatch(/Seq Scan on run_attempts/);
  });
});

describe("retention", () => {
  test("attempts go a year after they came", async () => {
    const { w, token } = await connected();
    await record(token, started());
    await record(token, started({ invocation: "22222222" }));
    await admin.query(
      `UPDATE nodrail.run_attempts SET received_at = now() - interval '400 days'
       WHERE workspace_id = $1 AND invocation = '0a1b2c3d'`,
      [w.id],
    );
    await applyRetention();
    expect(
      (await attempts(w)).map((row: { invocation: string }) => row.invocation),
    ).toEqual(["22222222"]);
  });
});

describe("migration", () => {
  test(
    "goes down and up again: the table, the switch and their grants",
    () =>
      withMigrationScratch(
        `${backendTestDatabase().database}_job_runs`,
        [JobAttempts9999997600000],
        async ({ owner, seed, ownerUrl }) => {
          const state = async () => {
            const [row] = await seed.query(
              `SELECT to_regclass('nodrail.run_attempts') IS NOT NULL AS attempts,
                      EXISTS (SELECT 1 FROM information_schema.columns
                              WHERE table_schema = 'nodrail'
                                AND table_name = 'evidence_verifiers'
                                AND column_name = 'accepts_runs') AS switch`,
            );
            return row;
          };
          expect(await state()).toEqual({ attempts: true, switch: true });
          const [grants] = await seed.query(
            `SELECT has_column_privilege('nodrail_app', 'nodrail.evidence_verifiers', 'accepts_runs', 'UPDATE') AS switch,
                    has_column_privilege('nodrail_app', 'nodrail.run_attempts', 'outcome', 'UPDATE') AS ends,
                    has_column_privilege('nodrail_app', 'nodrail.run_attempts', 'job', 'UPDATE') AS job,
                    has_table_privilege('nodrail_member_read', 'nodrail.run_attempts', 'SELECT') AS read,
                    has_table_privilege('nodrail_member_read', 'nodrail.run_attempts', 'INSERT') AS write,
                    (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class
                     WHERE oid = 'nodrail.run_attempts'::regclass) AS rls`,
          );
          expect(grants).toEqual({
            switch: true,
            ends: true,
            job: false,
            read: true,
            write: false,
            rls: true,
          });
          revertMigrationsThrough(ownerUrl, "JobAttempts");
          expect(await state()).toEqual({ attempts: false, switch: false });
          await owner.runMigrations();
          expect(await state()).toEqual({ attempts: true, switch: true });
        },
      ),
    120_000,
  );
});
