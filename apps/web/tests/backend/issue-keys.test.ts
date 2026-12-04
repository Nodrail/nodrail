// Issue keys (`ENG-123`): the issue a run works on, as its hook sends it
// (connected, with the run; local, on each reported event) and as a merged
// PR's head branch names it. Two runs on the same issue add up: their
// measured cost, their steps' verdicts and their PRs' outcomes. An issue
// key is checked as strictly as the hook checks it, and is the tables' own
// column under their row security.
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { GET as accessRoute } from "@/app/api/v1/runtime/access/route";
import { GET as scorecardRoute } from "@/app/api/v1/insights/scorecard/route";
import { GET as runsRoute } from "@/app/api/v1/runs/route";
import { withWorkspace } from "@/server/db/context";
import { RunIssueKey9999997100000 } from "@/server/db/migrations/9999997100000-RunIssueKey";
import { outcomeRunKey } from "@/server/modules/outcomes/ingest";
import { listOutcomes, outcomeInsights } from "@/server/modules/outcomes/reads";
import { listRuns } from "@/server/modules/runs";
import { spendBreakdown } from "@/server/modules/usage/reads";
import { runRefOf } from "@/server/modules/usage/sessions";
import {
  backendTestDatabase,
  revertMigrationsThrough,
  withMigrationScratch,
} from "../support/local-stack";
import { REPOSITORY } from "./oidc-issuer";
import { useIssuer } from "./oidc-issuer";
import { DAY, hex, pr, submitter, trusted } from "./outcomes-world";
import {
  MACHINE,
  getJson,
  reportingToken,
  send,
  span,
} from "./reporting-world";
import { publish, step } from "./runs-world";
import {
  admin,
  createAgent,
  issueToken,
  readerToken,
  useDatabase,
  type TestAgent,
  type TestWorkspace,
} from "./world";

useDatabase();
const issuer = useIssuer();
const submit = submitter(issuer);

const origin = "https://control.example.test";
beforeEach(() => vi.stubEnv("APP_ORIGIN", origin));

const OPUS = "claude-opus-4-5";

async function access(token: string, query: Record<string, string>) {
  const response = await accessRoute(
    new NextRequest(
      `${origin}/api/v1/runtime/access?${new URLSearchParams({
        call: `claude-code:${randomUUID()}`,
        ...query,
      })}`,
      { headers: { authorization: `Bearer ${token}` } },
    ),
    { params: Promise.resolve({}) },
  );
  return { status: response.status, json: await response.json() };
}

/** A whole step in a connected run on `issue`: started, then finished. */
async function work(
  token: string,
  run: { key: string; issue?: string },
  agent: string,
  verdict: string,
) {
  const id = `${agent}-${randomUUID().slice(0, 8)}`;
  await step(token, { run, step: { id, agent }, event: "started" });
  await step(token, {
    run,
    step: { id, agent },
    event: "finished",
    receipt: { text: `\`\`\`nodrail-receipt\nverdict: ${verdict}\n\`\`\`` },
  });
}

/** Measured spend of a session in a run, `ago` ms back. */
async function spend(
  w: TestWorkspace,
  bot: TestAgent,
  point: { run: string; session: string; cost: string; ago: number },
) {
  const at = new Date(Date.now() - point.ago);
  await admin.query(
    `INSERT INTO nodrail.usage_points
       (workspace_id, environment_id, installation_id, agent_id, user_id,
        session_ref, run_ref, host, signal, source, model, cost_usd,
        temporality, window_start, window_end, grew_at, point_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'claude-code', 'log',
             'claude_code.api_request', $8, $9, 'event', $10, $10, $10, $11)`,
    [
      w.id,
      w.environmentId,
      bot.installationId,
      bot.id,
      w.owner.userId,
      point.session,
      runRefOf(point.run),
      OPUS,
      point.cost,
      at,
      hex(32),
    ],
  );
}

const branchKey = (branch: string) => outcomeRunKey(REPOSITORY, branch);

describe("two runs on the same issue add up", () => {
  let w: TestWorkspace;
  let bot: TestAgent;
  let token: string;
  const api = branchKey("feat/ENG-7-api");
  const ui = branchKey("feat/ENG-7-ui");
  const other = branchKey("feat/ENG-8-x");
  const plain = branchKey("chore/deps");
  // Work on the issue that merged no PR of its own.
  const docs = branchKey("feat/ENG-7-docs");
  const sessions = {
    api: hex(16),
    ui: hex(16),
    other: hex(16),
    plain: hex(16),
    docs: hex(16),
  };

  beforeAll(async () => {
    ({ w } = await trusted());
    bot = await createAgent(w, "bot");
    await publish(w);
    token = await issueToken(w, bot);
    // The hook's access checks: each session in its run, on its issue.
    for (const [run, session, issue] of [
      [api, sessions.api, "ENG-7"],
      [ui, sessions.ui, "ENG-7"],
      [other, sessions.other, "ENG-8"],
      [plain, sessions.plain, null],
      [docs, sessions.docs, "ENG-7"],
    ] as const)
      expect(
        (
          await access(token, {
            run,
            session,
            event: "PreToolUse",
            ...(issue ? { issue } : {}),
          })
        ).status,
      ).toBe(200);
    // Their steps, each with its verdict.
    await work(token, { key: api, issue: "ENG-7" }, "qa", "pass");
    await work(token, { key: ui, issue: "ENG-7" }, "qa", "fail");
    await work(token, { key: ui, issue: "ENG-7" }, "reviewer", "ship");
    await work(token, { key: other, issue: "ENG-8" }, "qa", "pass");
    await work(token, { key: plain }, "qa", "pass");
    // Their measured cost, before their PRs merged.
    await spend(w, bot, {
      run: api,
      session: sessions.api,
      cost: "1.25",
      ago: 11 * DAY,
    });
    await spend(w, bot, {
      run: ui,
      session: sessions.ui,
      cost: "0.75",
      ago: 11 * DAY,
    });
    await spend(w, bot, {
      run: other,
      session: sessions.other,
      cost: "4.00",
      ago: 11 * DAY,
    });
    await spend(w, bot, {
      run: docs,
      session: sessions.docs,
      cost: "0.50",
      ago: 5 * DAY,
    });
    await spend(w, bot, {
      run: plain,
      session: sessions.plain,
      cost: "0.10",
      ago: 11 * DAY,
    });
    // Their PRs, from CI: ENG-7's two, ENG-8's one; one reverted.
    await submit(w, [
      pr(1, { head_branch: "feat/ENG-7-api" }),
      pr(2, {
        head_branch: "feat/ENG-7-ui",
        reverted: true,
        reverted_at: new Date(Date.now() - 9 * DAY).toISOString(),
        churned_lines: 0,
      }),
      pr(3, { head_branch: "feat/ENG-8-x" }),
      pr(4, { head_branch: "chore/deps" }),
      // No usage was measured for it: it still counts under its issue.
      pr(5, { head_branch: "ENG-9" }),
    ]);
  });

  const asOwner = <T>(read: (context: any) => Promise<T>) =>
    withWorkspace(w.owner, w.id, read);

  test("each table keeps the issue it was told", async () => {
    const runs = await admin.query(
      `SELECT key, issue_key FROM nodrail.runs WHERE workspace_id = $1 ORDER BY key`,
      [w.id],
    );
    expect(runs).toEqual([
      { key: plain, issue_key: null },
      { key: api, issue_key: "ENG-7" },
      { key: ui, issue_key: "ENG-7" },
      { key: other, issue_key: "ENG-8" },
    ]);
    const live = await admin.query(
      `SELECT session_ref, issue_key FROM nodrail.active_sessions
       WHERE workspace_id = $1`,
      [w.id],
    );
    expect(
      Object.fromEntries(live.map((r: any) => [r.session_ref, r.issue_key])),
    ).toEqual({
      [sessions.api]: "ENG-7",
      [sessions.ui]: "ENG-7",
      [sessions.other]: "ENG-8",
      [sessions.plain]: null,
      [sessions.docs]: "ENG-7",
    });
    const joined = await admin.query(
      `SELECT run_ref, issue_key FROM nodrail.run_sessions WHERE workspace_id = $1`,
      [w.id],
    );
    expect(
      Object.fromEntries(joined.map((r: any) => [r.run_ref, r.issue_key])),
    ).toEqual({
      [runRefOf(api)]: "ENG-7",
      [runRefOf(ui)]: "ENG-7",
      [runRefOf(other)]: "ENG-8",
      [runRefOf(plain)]: null,
      [runRefOf(docs)]: "ENG-7",
    });
    const outcomes = await admin.query(
      `SELECT pr_number, issue_key FROM nodrail.pr_outcomes
       WHERE workspace_id = $1 ORDER BY pr_number`,
      [w.id],
    );
    expect(outcomes.map((r: any) => r.issue_key)).toEqual([
      "ENG-7",
      "ENG-7",
      "ENG-8",
      null,
      "ENG-9",
    ]);
  });

  test("spend by issue: both runs' cost under their issue", async () => {
    const spent = await asOwner((context) =>
      spendBreakdown(context, "development", "30d", "issue"),
    );
    expect(spent.rows.map((r) => [r.key, r.label, r.costUsd])).toEqual([
      ["ENG-8", "ENG-8", "4"],
      ["ENG-7", "ENG-7", "2.5"],
      ["", "No issue", "0.1"],
    ]);
  });

  test("the runs on an issue, with their steps' verdicts", async () => {
    const listed = await asOwner((context) =>
      listRuns(context, "development", { issue: "ENG-7" }),
    );
    expect(listed.runs.map((r) => [r.key, r.issueKey])).toEqual(
      expect.arrayContaining([
        [api, "ENG-7"],
        [ui, "ENG-7"],
      ]),
    );
    expect(listed.runs).toHaveLength(2);
    const verdicts = listed.runs
      .flatMap((r) => r.agents)
      .map((a) => `${a.agent}:${a.verdict}`)
      .sort();
    expect(verdicts).toEqual(["qa:fail", "qa:pass", "reviewer:ship"]);
    // The search finds the issue too; an issue with no runs, none.
    const found = await asOwner((context) =>
      listRuns(context, "development", { q: "ENG-8" }),
    );
    expect(found.runs.map((r) => r.key)).toEqual([other]);
    const none = await asOwner((context) =>
      listRuns(context, "development", { issue: "ENG-404" }),
    );
    expect(none.runs).toEqual([]);
  });

  test("scorecards join an issue's completions, telemetry and pull request outcomes", async () => {
    const reader = await readerToken(w);
    const result = await getJson(
      scorecardRoute,
      "http://localhost/api/v1/insights/scorecard?by=issue&days=30",
      reader,
    );
    expect(result.status).toBe(200);
    expect(
      result.json.rows.find((row: { key: string }) => row.key === "ENG-7"),
    ).toMatchObject({
      steps: 3,
      measured_usage: { cost_usd: "2.5" },
      outcomes: {
        merged: 2,
        surviving: 1,
        cost_per_merged_usd: "1.25",
        cost_per_surviving_usd: "2.5",
      },
    });
  });

  test("PR outcomes by issue: both PRs under it, at both runs' cost", async () => {
    const insights = await asOwner((context) =>
      outcomeInsights(context, "development", "30d", "issue"),
    );
    const rows = Object.fromEntries(insights.rows.map((r) => [r.key, r]));
    expect(rows["ENG-7"]).toMatchObject({
      label: "ENG-7",
      runs: 3,
      mergeRate: 2 / 3,
      merged: 2,
      reverted: 1,
      surviving: 1,
      // All the issue's spend, its docs run's included ($2.50), over its
      // two PRs, and all of it over the one that survived.
      costPerMergedUsd: "1.25",
      costPerSurvivingUsd: "2.5",
    });
    expect(rows["ENG-8"]).toMatchObject({ merged: 1, costPerMergedUsd: "4" });
    expect(rows[""]).toMatchObject({ label: "No issue", merged: 1 });
    expect(rows["ENG-9"]).toMatchObject({
      label: "ENG-9",
      merged: 1,
      runs: 0,
      costPerMergedUsd: null,
    });
    expect(insights.totals.merged).toBe(5);
    const list = await asOwner((context) =>
      listOutcomes(context, "development", "30d"),
    );
    expect(
      list.outcomes
        .map((o) => [o.prNumber, o.issueKey])
        .sort(([a], [b]) => Number(a) - Number(b)),
    ).toEqual([
      [1, "ENG-7"],
      [2, "ENG-7"],
      [3, "ENG-8"],
      [4, null],
      [5, "ENG-9"],
    ]);
  });

  test("over the API: runs on an issue, and a key that isn't one refused", async () => {
    const reader = await readerToken(w);
    const get = (query: string) =>
      getJson(runsRoute, `http://localhost/api/v1/runs?${query}`, reader);
    const found = await get("issue=ENG-8");
    expect(found.status).toBe(200);
    expect(found.json.items.map((r: any) => [r.key, r.issue_key])).toEqual([
      [other, "ENG-8"],
    ]);
    expect((await get("issue=fix%20it")).status).toBe(422);
  });

  test("an issue key that isn't one is refused, never cut", async () => {
    const refused = await access(token, {
      run: api,
      session: sessions.api,
      issue: "fix the login bug",
    });
    expect(refused.status).toBe(422);
    await expect(
      step(token, {
        run: { key: api, issue: "../ENG-7" },
        step: { id: "x", agent: "qa" },
        event: "started",
      }),
    ).rejects.toThrow();
    await expect(
      admin.query(
        `UPDATE nodrail.runs SET issue_key = 'ENG 7' WHERE workspace_id = $1`,
        [w.id],
      ),
    ).rejects.toThrow(/runs_issue_key/);
  });
});

describe("a local run's issue, as reported", () => {
  test("rides on each event, joins its session's usage, and adds up by issue", async () => {
    const { w } = await trusted();
    const bot = await createAgent(w, "bot");
    const secret = await reportingToken(w, w.owner);
    const run = branchKey("feat/OPS-3-cache");
    const session = "1".repeat(32);
    const event = (attributes: Record<string, string>) =>
      span("nodrail.run.event", {
        "nodrail.machine": MACHINE,
        "nodrail.host": "claude-code",
        "nodrail.run": runRefOf(run),
        "nodrail.run.event": "step.finished",
        "nodrail.agent": "qa",
        "nodrail.step": "s1",
        "nodrail.verdict": "pass",
        "nodrail.session": session,
        ...attributes,
      });
    const answer = await send(secret, [
      event({ "nodrail.issue": "OPS-3" }),
      // Not an issue key: the span is refused, not cut.
      event({ "nodrail.issue": "fix the cache" }),
    ]);
    expect(answer.status).toBe(200);
    const kept = await admin.query(
      `SELECT issue_key, details->>'verdict' AS verdict
       FROM nodrail.reported_events WHERE workspace_id = $1`,
      [w.id],
    );
    expect(kept).toEqual([{ issue_key: "OPS-3", verdict: "pass" }]);
    await spend(w, bot, { run, session, cost: "0.5", ago: DAY });
    const spent = await withWorkspace(w.owner, w.id, (context) =>
      spendBreakdown(context, "development", "7d", "issue"),
    );
    expect(spent.rows.map((r) => [r.key, r.costUsd])).toEqual([
      ["OPS-3", "0.5"],
    ]);
  });
});

describe("migration", () => {
  test(
    "adds each issue column under its table's checks and grants, reads kept outcomes' branches, and goes down",
    () =>
      withMigrationScratch(
        `${backendTestDatabase().database}_issue`,
        [RunIssueKey9999997100000],
        async ({ owner, seed, ownerUrl }) => {
          const TABLES = [
            "runs",
            "active_sessions",
            "run_sessions",
            "reported_events",
            "pr_outcomes",
          ];
          const shape = async () =>
            seed.query(
              `SELECT c.table_name,
                      EXISTS (SELECT 1 FROM pg_indexes i
                              WHERE i.schemaname = 'nodrail'
                                AND i.indexname = c.table_name || '_by_issue') AS indexed,
                      (SELECT convalidated FROM pg_constraint
                       WHERE conname = c.table_name || '_issue_key') AS checked,
                      has_column_privilege('nodrail_member_read',
                        'nodrail.' || c.table_name, 'issue_key', 'SELECT') AS read
               FROM information_schema.columns c
               WHERE c.table_schema = 'nodrail' AND c.column_name = 'issue_key'
               ORDER BY c.table_name`,
            );
          const expected = TABLES.map((table) => ({
            table_name: table,
            indexed: true,
            checked: true,
            read: true,
          })).sort((a, b) => a.table_name.localeCompare(b.table_name));
          expect(await shape()).toEqual(expected);
          const [grants] = await seed.query(
            `SELECT has_column_privilege('nodrail_app', 'nodrail.runs', 'issue_key', 'UPDATE') AS runs,
                    has_column_privilege('nodrail_app', 'nodrail.active_sessions', 'issue_key', 'UPDATE') AS sessions,
                    has_column_privilege('nodrail_app', 'nodrail.runs', 'key', 'UPDATE') AS key`,
          );
          expect(grants).toEqual({ runs: true, sessions: true, key: false });

          revertMigrationsThrough(ownerUrl, "RunIssueKey");
          expect(await shape()).toEqual([]);
          // Outcomes kept before: more than one batch, some naming an issue.
          await seed.query("SET session_replication_role = replica");
          await seed.query(
            `INSERT INTO nodrail.pr_outcomes
               (workspace_id, environment_id, verifier_id, repository_id,
                repository, pr_number, head_branch, base_branch, merge_sha,
                merged_at, merged_unmodified, reverted, lines_added,
                lines_removed, run_key, run_ref, observed_at)
             SELECT $1, $2, $3, '1', 'acme/ci', i,
                    CASE WHEN i % 2 = 0 THEN 'feat/ENG-' || i || '-x'
                         WHEN i % 3 = 0 THEN 'feat/' || repeat('A', 70) || '-1'
                         ELSE 'docs-' || i END,
                    'main', repeat('a', 40), now(), true, false, 1, 0,
                    'github.com/acme/ci/x', repeat('b', 32), now()
             FROM generate_series(1, 1500) i`,
            [randomUUID(), randomUUID(), randomUUID()],
          );
          await seed.query("SET session_replication_role = origin");
          await owner.runMigrations();
          expect(await shape()).toEqual(expected);
          const [filled] = await seed.query(
            `SELECT count(*) FILTER (WHERE issue_key = 'ENG-' || pr_number)::int AS named,
                    count(*) FILTER (WHERE issue_key IS NULL)::int AS none,
                    count(*)::int AS kept,
                    (SELECT count(*)::int FROM pg_policies
                     WHERE policyname = 'issue_key_backfill') AS leftover
             FROM nodrail.pr_outcomes`,
          );
          // Even ones name ENG-<n>; the rest name none, a key past 64
          // characters included.
          expect(filled).toEqual({
            named: 750,
            none: 750,
            kept: 1500,
            leftover: 0,
          });
        },
      ),
    120_000,
  );
});
