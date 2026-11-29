// What agent work cost and what came of it, live: Claude Code's own
// telemetry (the documented OTLP log export, sent with the machine
// credential) shows on the run it joined through the hook; two runs that
// changed the same files show as a conflict on Activity → Live with the
// order to merge them in; and a merged pull request puts its cost per
// surviving PR in Insights and on its run's page.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { connected, expectQuiet, server, startSubagent } from "./hook";
import { connectedProject, type ConnectedProject } from "./project";
import fixture from "../tests/fixtures/otlp/claude-code-logs.json" with { type: "json" };
import {
  endLiveSessions,
  expectAccessible,
  fact,
  liveSession,
  openRun,
  previewFile,
  publish,
  touched,
  withDatabase,
} from "./helpers";

const rules = `- required_engine_version: 3

- rule: Start subagents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
`;

/** When the fixtures' times start (see tests/fixtures/otlp/README.md). */
const FIXTURE_START = 1795000000000000000n;

/**
 * Claude Code's documented log export (three API requests: the main agent
 * on Opus, an Explore subagent on Sonnet, a compaction on Haiku; $0.0504 in
 * all), from session `sessionId`, moved to a minute ago.
 */
function claudeCodeLogs(sessionId: string) {
  // The fixture is part of the test's code, not a file read at run time.
  const text = JSON.stringify(fixture);
  const shift = BigInt(Date.now() - 60_000) * 1_000_000n - FIXTURE_START;
  return JSON.parse(text, (key, value: unknown) => {
    if (key.endsWith("UnixNano") && typeof value === "string")
      return String(BigInt(value) + shift);
    if (
      value !== null &&
      typeof value === "object" &&
      (value as { key?: unknown }).key === "session.id"
    )
      return { key: "session.id", value: { stringValue: sessionId } };
    return value;
  }) as object;
}

/**
 * Sends the export as Claude Code does: with the header its
 * otelHeadersHelper prints, the project's machine credential.
 */
async function sendLogs(project: ConnectedProject, sessionId: string) {
  // As Claude Code runs it: no folder, in the project.
  const { stdout } = await project.nodrail(["otel-headers"]);
  const headers = JSON.parse(stdout) as { Authorization: string };
  expect(headers.Authorization).toMatch(/^Bearer ndr_/);
  const response = await fetch(`${server}/api/v1/otlp/v1/logs`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(claudeCodeLogs(sessionId)),
  });
  expect(response.status).toBe(200);
  // Everything kept: OTLP answers a full success with no partialSuccess.
  expect(await response.json()).toEqual({});
}

/**
 * A Claude Code session working in run `key`: the installed hook's call
 * names the run and the session's hash to the control plane, then the
 * session's telemetry arrives under the same session id.
 */
async function measuredRun(project: ConnectedProject, key: string) {
  const sessionId = randomUUID();
  await project.hook(
    "git status",
    { session_id: sessionId },
    { NODRAIL_RUN: key },
  );
  await sendLogs(project, sessionId);
}

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const runRef = (key: string) =>
  createHash("sha256").update(key).digest("hex").slice(0, 32);

/**
 * PR `number` of acme/app, merged from `branch` just now, as a CI job's
 * outcomes submission stores it (OIDC-signed tokens are GitHub's alone, so
 * the row goes in directly), through a verifier an admin let send them.
 */
const mergedPr = (slug: string, branch: string, number: number) =>
  withDatabase(async (client) => {
    const key = `github.com/acme/app/${branch}`;
    const inserted = await client.query(
      `WITH target AS (
         SELECT w.id AS workspace_id, e.id AS environment_id, m.user_id
         FROM nodrail.workspaces w
         JOIN nodrail.environments e
           ON e.workspace_id = w.id AND e.slug = 'development'
         JOIN nodrail.workspace_memberships m ON m.workspace_id = w.id
         WHERE w.slug = $1
         LIMIT 1
       ), verifier AS (
         INSERT INTO nodrail.evidence_verifiers
           (workspace_id, name, environment_ids, repository_id, repository,
            job_workflow_ref, allowed_refs, created_by, accepts_outcomes)
         SELECT workspace_id, 'outcomes', ARRAY[environment_id], '424242',
                'acme/app',
                'acme/app/.github/workflows/nodrail-outcomes.yml@refs/heads/main',
                ARRAY['refs/heads/main'], user_id, true
         FROM target
         RETURNING id, workspace_id
       )
       INSERT INTO nodrail.pr_outcomes
         (workspace_id, environment_id, verifier_id, repository_id, repository,
          pr_number, head_branch, base_branch, merge_sha, merged_at,
          merged_unmodified, reverted, lines_added, lines_removed,
          churn_window_days, churned_lines, run_key, run_ref, observed_at)
       SELECT t.workspace_id, t.environment_id, v.id, '424242', 'acme/app',
              $2, $3, 'main', $4, clock_timestamp(), true, false, 120, 8, 7,
              12, $5, $6, clock_timestamp()
       FROM target t JOIN verifier v ON v.workspace_id = t.workspace_id`,
      [slug, number, branch, hex(20), key, runRef(key)],
    );
    expect(inserted.rowCount).toBe(1);
    return key;
  });

/** The project folder a test made, removed once it ends. */
let opened: ConnectedProject | null = null;

test.describe("measured work in Cloud", () => {
  test.afterEach(() => {
    opened?.close();
    opened = null;
  });

  test("a run's page shows what its sessions cost, as Claude Code's telemetry measured it", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const project = (opened = await connectedProject(page, "Run cost"));
    const { base, userSettings } = project;
    // apply set Claude Code up to send its usage here, in the person's own
    // settings, and nothing more.
    expect(userSettings.env).toMatchObject({
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_METRICS_EXPORTER: "otlp",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_ENDPOINT: `${server}/api/v1/otlp`,
      OTEL_METRICS_INCLUDE_SESSION_ID: "true",
      OTEL_LOG_USER_PROMPTS: "0",
      OTEL_LOG_TOOL_DETAILS: "0",
    });
    expect(userSettings.otelHeadersHelper).toMatch(/ otel-headers$/);
    const key = `feat/cost-${Date.now()}`;
    await measuredRun(project, key);

    const glance = await openRun(page, base, key);
    await expect(fact(glance, "Cost (measured)")).toHaveText(
      "$0.05 · 39.6K tokens",
    );
    // By name, as the usage panel lists them.
    await expect(fact(glance, "Models")).toHaveText(
      "claude-haiku-4-5, claude-opus-4-5, claude-sonnet-4-5",
    );
    const usage = page.getByRole("region", { name: "Measured usage" });
    await expect(fact(usage, "Cost")).toHaveText("$0.05");
    await expect(
      usage
        .getByRole("table", { name: "Usage by model" })
        .locator("[data-slot=usage-model]")
        .filter({ hasText: "claude-opus-4-5" })
        .getByRole("cell"),
    ).toHaveText([
      "claude-opus-4-5",
      "$0.04",
      "1.2K tokens",
      "800 tokens",
      "30K tokens",
      "2K tokens",
    ]);
    await expect(
      usage.locator("[data-slot=usage-scope]").getByRole("cell"),
    ).toHaveText([
      "Main agent",
      "34K tokens",
      "Subagents",
      "5.5K tokens",
      "Auxiliary (summaries, compaction)",
      "120 tokens",
    ]);
    // Prompts, emails and account ids in the export never reach a page.
    await expect(page.getByRole("main")).not.toContainText("dev@example.test");
    await expect(page.getByRole("main")).not.toContainText(
      "deploy the secret thing",
    );
    await expectAccessible(page);
  });

  test("Activity → Live shows two runs that changed the same files and the order to merge them", async ({
    page,
  }) => {
    const { base, slug, env } = await connected(page, "Conflicts");
    await previewFile(page, base, rules);
    await publish(page);
    const stamp = Date.now();
    const first = `feat/first-${stamp}`;
    const second = `feat/second-${stamp}`;
    const alone = `feat/alone-${stamp}`;
    for (const [at, run] of [first, second, alone].entries())
      expectQuiet(
        await startSubagent(
          { session_id: `e2e-conflict-${stamp}-${at}`, cwd: process.cwd() },
          "helper",
          "Tidy the notes",
          { ...env, NODRAIL_RUN: run },
        ),
      );
    await endLiveSessions(slug);
    for (const run of [first, second, alone]) await liveSession(slug, run, 0);
    for (const run of [first, second]) {
      await touched(slug, run, "src/app.ts");
      await touched(slug, run, "src/lib.ts");
    }
    await touched(slug, alone, "docs/readme.md");

    await page.goto(`${base}/activity?view=live`);
    const runs = page.getByRole("table", { name: "Active runs" });
    await expect(runs.locator("[data-slot=active-run]")).toHaveCount(3);
    await expect(
      runs
        .locator("[data-slot=active-run]")
        .filter({ hasText: first })
        .getByRole("cell")
        .last(),
    ).toHaveText("1 run");
    await expect(
      runs
        .locator("[data-slot=active-run]")
        .filter({ hasText: alone })
        .getByRole("cell")
        .last(),
    ).toHaveText("None");
    const conflicts = page.getByRole("list", { name: "Conflicts" });
    await expect(conflicts.locator("[data-slot=run-conflict]")).toHaveText([
      new RegExp(
        `^(${first} and ${second}|${second} and ${first}) changed 2 of the same files$`,
      ),
    ]);
    // The run that overlaps nothing merges first; of the two that overlap,
    // the one whose session started first.
    await expect(
      page
        .getByRole("list", { name: "Suggested merge order" })
        .getByRole("listitem"),
    ).toHaveText([alone, first, second]);
    await expectAccessible(page);
  });

  test("a merged pull request's cost per surviving PR shows in Insights and on its run", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const project = (opened = await connectedProject(page, "Cost per PR"));
    const { base, slug } = project;
    const branch = `feat/pr-${Date.now()}`;
    const key = `github.com/acme/app/${branch}`;
    await measuredRun(project, key);
    await mergedPr(slug, branch, 7);

    await page.goto(`${base}/insights`);
    const survives = page.getByRole("region", {
      name: "Which agent work survives?",
    });
    const figures = survives.locator("[data-slot=insight-figures]");
    await expect(figures).toContainText(/Merged PRs\s*1/);
    await expect(figures).toContainText(/Cost per merged PR\s*\$0\.05/);
    await expect(figures).toContainText(/Cost per surviving PR\s*\$0\.05/);
    await expect(
      survives
        .getByRole("table", { name: "Recent merged pull requests" })
        .locator("[data-slot=outcome-row]")
        .getByRole("cell"),
    ).toHaveText(["acme/app#7", branch, /ago|now/, "Survived", "$0.05"]);
    const spend = page.getByRole("region", {
      name: "What does agent work cost?",
    });
    await expect(spend.locator("[data-slot=insight-figures]")).toContainText(
      /Measured spend\s*\$0\.05/,
    );
    await expectAccessible(page);

    const glance = await openRun(page, base, key);
    await expect(fact(glance, "Pull request")).toHaveText(
      "acme/app#7 · Survived",
    );
    const outcome = page.getByRole("region", { name: "Pull request outcome" });
    await expect(outcome).toContainText("12 of 120 added lines changed again");
  });
});
