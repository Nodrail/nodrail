// Declared keys: the values a team groups its runs by, such as an `issue`
// key's `ENG-123`, as the hook sends the ones declared `share: cloud`
// (connected, with the run and the access check; local, on each reported
// event) and as a merged PR's head branch gives them with the `branch:`
// sources the environment's policy declares. Two runs with the same value
// add up: their measured cost, their steps' verdicts and their PRs'
// outcomes. A value is checked as strictly as the hook checks it, and is
// the tables' own column under their row security.
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { GET as accessRoute } from "@/app/api/v1/runtime/access/route";
import { GET as spendRoute } from "@/app/api/v1/insights/spend/route";
import { GET as runsRoute } from "@/app/api/v1/runs/route";
import { GET as stepsRoute } from "@/app/api/v1/runs/steps/route";
import { withWorkspace } from "@/server/db/context";
import { outcomeRunKey } from "@/server/modules/outcomes/ingest";
import { listOutcomes, outcomeInsights } from "@/server/modules/outcomes/reads";
import { listRuns } from "@/server/modules/runs";
import { sharedKeyNames } from "@/server/modules/keys";
import { spendBreakdown } from "@/server/modules/usage/reads";
import { runRefOf } from "@/server/modules/usage/sessions";
import { ORIGIN, REPOSITORY } from "./oidc-issuer";
import { useIssuer } from "./oidc-issuer";
import { DAY, hex, pr, submitter, trusted } from "./outcomes-world";
import {
  MACHINE,
  getJson,
  reportingToken,
  send,
  span,
} from "./reporting-world";
import { publish, RULES, step } from "./runs-world";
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

// The origin outcomes' tokens are minted for, so CI's audience matches.
const origin = ORIGIN;
beforeEach(() => vi.stubEnv("APP_ORIGIN", origin));

const OPUS = "claude-opus-4-5";

/**
 * The runs rules with two keys: `issue`, shared, read from a branch such
 * as feat/ENG-7-api; and `customer`, kept on the machine, whose branch
 * source the control plane must never read.
 */
const KEYED = RULES.replace(
  "- required_engine_version: 3\n",
  `- required_engine_version: 4

- contracts:
    keys:
      issue:
        from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\\\d+)"]
        share: cloud
      customer:
        from: ["branch:feat/([a-z]+)-"]
`,
);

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

/** A whole step in a connected run with `keys`: started, then finished. */
async function work(
  token: string,
  run: { key: string; keys?: Record<string, string> },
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
const issue = (value: string) => ({ "key.issue": value });

describe("two runs with the same value add up", () => {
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
    await publish(w, KEYED);
    token = await issueToken(w, bot);
    // The hook's access checks: each session in its run, with its value.
    for (const [run, session, value] of [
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
            ...(value ? issue(value) : {}),
          })
        ).status,
      ).toBe(200);
    // Their steps, each with its verdict.
    await work(token, { key: api, keys: { issue: "ENG-7" } }, "qa", "pass");
    await work(token, { key: ui, keys: { issue: "ENG-7" } }, "qa", "fail");
    await work(
      token,
      { key: ui, keys: { issue: "ENG-7" } },
      "reviewer",
      "ship",
    );
    await work(token, { key: other, keys: { issue: "ENG-8" } }, "qa", "pass");
    await work(token, { key: plain }, "qa", "pass");
    // Their measured cost, before their PRs merged.
    for (const [run, session, cost, ago] of [
      [api, sessions.api, "1.25", 11 * DAY],
      [ui, sessions.ui, "0.75", 11 * DAY],
      [other, sessions.other, "4.00", 11 * DAY],
      [docs, sessions.docs, "0.50", 5 * DAY],
      [plain, sessions.plain, "0.10", 11 * DAY],
    ] as const)
      await spend(w, bot, { run, session, cost, ago });
    // Their PRs, from CI: ENG-7's two, ENG-8's one; one reverted. The job
    // read each branch's keys with nodrail.yaml, and sent `customer` and
    // `team` too, which the live policy doesn't share.
    await submit(w, [
      pr(1, {
        head_branch: "feat/ENG-7-api",
        keys: { issue: "ENG-7", customer: "acme", team: "api" },
      }),
      pr(2, {
        head_branch: "feat/ENG-7-ui",
        keys: { issue: "ENG-7" },
        reverted: true,
        reverted_at: new Date(Date.now() - 9 * DAY).toISOString(),
        churned_lines: 0,
      }),
      pr(3, { head_branch: "feat/ENG-8-x", keys: { issue: "ENG-8" } }),
      pr(4, { head_branch: "chore/deps" }),
      // No usage was measured for it: it still counts under its value.
      pr(5, { head_branch: "ENG-9", keys: { issue: "ENG-9" } }),
    ]);
  });

  const asOwner = <T>(read: (context: any) => Promise<T>) =>
    withWorkspace(w.owner, w.id, read);

  test("each table keeps the keys it was told", async () => {
    const runs = await admin.query(
      `SELECT key, keys FROM nodrail.runs WHERE workspace_id = $1 ORDER BY key`,
      [w.id],
    );
    expect(runs).toEqual([
      { key: plain, keys: {} },
      { key: api, keys: { issue: "ENG-7" } },
      { key: ui, keys: { issue: "ENG-7" } },
      { key: other, keys: { issue: "ENG-8" } },
    ]);
    const live = await admin.query(
      `SELECT session_ref, keys FROM nodrail.active_sessions
       WHERE workspace_id = $1`,
      [w.id],
    );
    expect(
      Object.fromEntries(live.map((r: any) => [r.session_ref, r.keys])),
    ).toEqual({
      [sessions.api]: { issue: "ENG-7" },
      [sessions.ui]: { issue: "ENG-7" },
      [sessions.other]: { issue: "ENG-8" },
      [sessions.plain]: {},
      [sessions.docs]: { issue: "ENG-7" },
    });
    const joined = await admin.query(
      `SELECT run_ref, keys FROM nodrail.run_sessions WHERE workspace_id = $1`,
      [w.id],
    );
    expect(
      Object.fromEntries(joined.map((r: any) => [r.run_ref, r.keys])),
    ).toEqual({
      [runRefOf(api)]: { issue: "ENG-7" },
      [runRefOf(ui)]: { issue: "ENG-7" },
      [runRefOf(other)]: { issue: "ENG-8" },
      [runRefOf(plain)]: {},
      [runRefOf(docs)]: { issue: "ENG-7" },
    });
  });

  test("PR outcomes keep the keys the job sent that the live policy shares", async () => {
    const outcomes = await admin.query(
      `SELECT pr_number, keys FROM nodrail.pr_outcomes
       WHERE workspace_id = $1 ORDER BY pr_number`,
      [w.id],
    );
    // `customer` is declared but kept on the machine, `team` not declared:
    // neither is kept, whatever the job sent.
    expect(outcomes.map((r: any) => r.keys)).toEqual([
      { issue: "ENG-7" },
      { issue: "ENG-7" },
      { issue: "ENG-8" },
      {},
      { issue: "ENG-9" },
    ]);
    expect(await asOwner((c) => sharedKeyNames(c, "development"))).toEqual([
      "issue",
    ]);
  });

  test("spend by key: both runs' cost under their value", async () => {
    const spent = await asOwner((context) =>
      spendBreakdown(context, "development", "30d", "key.issue"),
    );
    expect(spent.rows.map((r) => [r.key, r.label, r.costUsd])).toEqual([
      ["ENG-8", "ENG-8", "4"],
      ["ENG-7", "ENG-7", "2.5"],
      ["", "No issue", "0.1"],
    ]);
    const reader = await readerToken(w);
    const over = await getJson(
      spendRoute,
      "http://localhost/api/v1/insights/spend?range=30d&by=key.issue",
      reader,
    );
    expect(over.status).toBe(200);
    expect(over.json.by).toBe("key.issue");
    for (const by of ["issue", "key.Issue", "key."])
      expect(
        (
          await getJson(
            spendRoute,
            `http://localhost/api/v1/insights/spend?by=${by}`,
            reader,
          )
        ).status,
      ).toBe(422);
  });

  test("the runs with a value, with their steps' verdicts", async () => {
    const listed = await asOwner((context) =>
      listRuns(context, "development", { keys: { issue: "ENG-7" } }),
    );
    expect(listed.runs.map((r) => [r.key, r.keys])).toEqual(
      expect.arrayContaining([
        [api, { issue: "ENG-7" }],
        [ui, { issue: "ENG-7" }],
      ]),
    );
    expect(listed.runs).toHaveLength(2);
    const verdicts = listed.runs
      .flatMap((r) => r.agents)
      .map((a) => `${a.agent}:${a.verdict}`)
      .sort();
    expect(verdicts).toEqual(["qa:fail", "qa:pass", "reviewer:ship"]);
    // The search finds a value too; a value with no runs, none.
    const found = await asOwner((context) =>
      listRuns(context, "development", { q: "ENG-8" }),
    );
    expect(found.runs.map((r) => r.key)).toEqual([other]);
    const none = await asOwner((context) =>
      listRuns(context, "development", { keys: { issue: "ENG-404" } }),
    );
    expect(none.runs).toEqual([]);
  });

  test("the step query groups a value's steps and the pull requests they went into", async () => {
    // The steps were done before their PRs merged (ten days ago).
    await admin.query(
      `UPDATE nodrail.run_steps
       SET finished_at = finished_at - interval '12 days'
       WHERE workspace_id = $1`,
      [w.id],
    );
    const reader = await readerToken(w);
    const measures = "count,per_merged(usage.usd)";
    const result = await getJson(
      stepsRoute,
      `http://localhost/api/v1/runs/steps?group_by=key.issue&since=30d&measures=${measures}`,
      reader,
    );
    expect(result.status).toBe(200);
    expect(result.json.group_by).toBe("key.issue");
    expect(result.json.rows).toEqual([
      {
        group: "ENG-7",
        values: {
          count: 3,
          "per_merged(usage.usd)": { sum: null, merged: 2 },
        },
      },
      {
        group: "ENG-8",
        values: {
          count: 1,
          "per_merged(usage.usd)": { sum: null, merged: 1 },
        },
      },
      {
        group: null,
        values: {
          count: 1,
          "per_merged(usage.usd)": { sum: null, merged: 1 },
        },
      },
    ]);
    // Filtered by a value: only that value's runs.
    const filtered = await getJson(
      stepsRoute,
      "http://localhost/api/v1/runs/steps?group_by=agent&since=30d&key.issue=ENG-7",
      reader,
    );
    expect(filtered.status).toBe(200);
    expect(filtered.json.rows).toEqual([
      { group: "qa", values: { count: 2 } },
      { group: "reviewer", values: { count: 1 } },
    ]);
  });

  test("PR outcomes by key: both PRs under it, at both runs' cost", async () => {
    const insights = await asOwner((context) =>
      outcomeInsights(context, "development", "30d", "key.issue"),
    );
    expect(insights.by).toBe("key.issue");
    const rows = Object.fromEntries(insights.rows.map((r) => [r.key, r]));
    expect(rows["ENG-7"]).toMatchObject({
      label: "ENG-7",
      runs: 3,
      mergeRate: 2 / 3,
      merged: 2,
      reverted: 1,
      surviving: 1,
      // All the value's spend, its docs run's included ($2.50), over its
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
        .map((o) => [o.prNumber, o.keys])
        .sort(([a], [b]) => Number(a) - Number(b)),
    ).toEqual([
      [1, { issue: "ENG-7" }],
      [2, { issue: "ENG-7" }],
      [3, { issue: "ENG-8" }],
      [4, {}],
      [5, { issue: "ENG-9" }],
    ]);
  });

  test("over the API: runs with a value, and a value that isn't one refused", async () => {
    const reader = await readerToken(w);
    const get = (query: string) =>
      getJson(runsRoute, `http://localhost/api/v1/runs?${query}`, reader);
    const found = await get("key.issue=ENG-8");
    expect(found.status).toBe(200);
    expect(found.json.items.map((r: any) => [r.key, r.keys])).toEqual([
      [other, { issue: "ENG-8" }],
    ]);
    for (const query of [
      "key.issue=fix%20it",
      "key.Issue=ENG-8",
      "issue=ENG-8",
      "keys=x",
    ])
      expect((await get(query)).status, query).toBe(422);
  });

  test("a value that isn't one is refused, never cut", async () => {
    for (const query of [
      issue("fix the login bug") as Record<string, string>,
      { "key.Issue": "ENG-7" },
      issue("x".repeat(129)),
    ])
      expect(
        (await access(token, { run: api, session: sessions.api, ...query }))
          .status,
        JSON.stringify(query),
      ).toBe(422);
    await expect(
      step(token, {
        run: { key: api, keys: { issue: "../ENG-7" } },
        step: { id: "x", agent: "qa" },
        event: "started",
      }),
    ).rejects.toThrow();
    await expect(
      admin.query(
        `UPDATE nodrail.runs SET keys = '{"issue": "ENG 7"}' WHERE workspace_id = $1`,
        [w.id],
      ),
    ).rejects.toThrow(/runs_keys/);
    await expect(
      admin.query(
        `UPDATE nodrail.runs SET keys = '{"Issue": "ENG-7"}' WHERE workspace_id = $1`,
        [w.id],
      ),
    ).rejects.toThrow(/runs_keys/);
  });
});

describe("a policy without keys", () => {
  let w: TestWorkspace;
  beforeAll(async () => {
    ({ w } = await trusted());
    await createAgent(w, "bot");
    await publish(w);
    await submit(w, [
      pr(1, { head_branch: "feat/ENG-7-api", keys: { issue: "ENG-7" } }),
    ]);
  });

  test("keeps no key a PR was sent with: none is built in, none declared", async () => {
    expect(
      await admin.query(
        "SELECT keys FROM nodrail.pr_outcomes WHERE workspace_id = $1",
        [w.id],
      ),
    ).toEqual([{ keys: {} }]);
    expect(
      await withWorkspace(w.owner, w.id, (c) =>
        sharedKeyNames(c, "development"),
      ),
    ).toEqual([]);
  });
});

describe("undeclared keys", () => {
  test("only keys the live policy shares are kept, whatever a hook sends", async () => {
    const { w } = await trusted();
    const bot = await createAgent(w, "bot");
    await publish(w, KEYED);
    const token = await issueToken(w, bot);
    const run = branchKey("feat/ENG-12-shared");
    const session = hex(16);
    const sent = { "key.customer": "acme", "key.team": "cache" };
    expect(
      (
        await access(token, {
          run,
          session,
          event: "PreToolUse",
          ...issue("ENG-12"),
          ...sent,
        })
      ).status,
    ).toBe(200);
    await work(
      token,
      { key: run, keys: { issue: "ENG-12", customer: "acme", team: "cache" } },
      "qa",
      "pass",
    );
    for (const [table, column, value] of [
      ["runs", "key", run],
      ["active_sessions", "session_ref", session],
      ["run_sessions", "run_ref", runRefOf(run)],
    ])
      expect(
        await admin.query(
          `SELECT keys FROM nodrail.${table} WHERE workspace_id = $1 AND ${column} = $2`,
          [w.id, value],
        ),
        table,
      ).toEqual([{ keys: { issue: "ENG-12" } }]);
  });
});

describe("the control plane runs no key expression", () => {
  test("an expression that would never end, stored past the grammar, costs nothing", async () => {
    const { w } = await trusted();
    await createAgent(w, "bot");
    await publish(w, KEYED);
    // Straight into the stored policy: what publishing would have refused.
    await admin.query(
      `UPDATE nodrail.policy_versions
       SET run_policy = jsonb_set(run_policy, '{keys}', $2::jsonb)
       WHERE workspace_id = $1`,
      [
        w.id,
        JSON.stringify({
          issue: {
            from: ["branch:(?:a|a)*(x)"],
            pattern: "(\\w*\\w*\\w*\\w*x)",
            share: "cloud",
          },
        }),
      ],
    );
    const branch = `feat/${"a".repeat(60)}`;
    const started = performance.now();
    await submit(w, [
      pr(1, { head_branch: branch, keys: { issue: "a".repeat(40) } }),
      pr(2, { head_branch: branch }),
    ]);
    expect(performance.now() - started).toBeLessThan(2_000);
    // The value the job sent is kept as sent; none is read from a branch.
    expect(
      await admin.query(
        `SELECT pr_number, keys FROM nodrail.pr_outcomes
         WHERE workspace_id = $1 ORDER BY pr_number`,
        [w.id],
      ),
    ).toEqual([
      { pr_number: 1, keys: { issue: "a".repeat(40) } },
      { pr_number: 2, keys: {} },
    ]);
  });

  test("a value or a name that isn't one refuses the submission", async () => {
    const { w } = await trusted();
    await publish(w, KEYED);
    for (const keys of [
      { issue: "fix the login" },
      { issue: "x".repeat(129) },
      { Issue: "ENG-7" },
    ])
      await expect(
        submit(w, [pr(1, { keys } as never)]),
        JSON.stringify(keys),
      ).rejects.toThrow();
  });
});

describe("a local run's keys, as reported", () => {
  test("ride on each event, join its session's usage, and add up by key", async () => {
    const { w } = await trusted();
    const bot = await createAgent(w, "bot");
    await publish(w, KEYED);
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
      // `customer` is declared but kept local, `team` not declared at all:
      // neither is kept, whatever a report says.
      event({
        "nodrail.key.issue": "OPS-3",
        "nodrail.key.customer": "acme",
        "nodrail.key.team": "cache",
      }),
      // Not a value: the key is left out, never cut; the event is kept.
      event({ "nodrail.key.issue": "the cache issue", "nodrail.step": "s2" }),
    ]);
    expect(answer.status).toBe(200);
    const kept = await admin.query(
      `SELECT keys, step FROM nodrail.reported_events
       WHERE workspace_id = $1 ORDER BY step`,
      [w.id],
    );
    expect(kept).toEqual([
      { keys: { issue: "OPS-3" }, step: "s1" },
      { keys: {}, step: "s2" },
    ]);
    await spend(w, bot, { run, session, cost: "0.5", ago: DAY });
    const spent = await withWorkspace(w.owner, w.id, (context) =>
      spendBreakdown(context, "development", "7d", "key.issue"),
    );
    expect(spent.rows.map((r) => [r.key, r.costUsd])).toEqual([
      ["OPS-3", "0.5"],
    ]);
  });
});
