// Telemetry budgets on the control plane (M2): where each stands is counted
// from the measured usage itself, through effectiveUsage(), for this
// installation's run, the environment or a person, per run or per day; the
// model lever is judged for a subagent's declared model; the console sees
// every window; the windows keep to their workspace; budget run events are
// kept, not rejected; and the migration goes down and up.
import { createHash, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { describe, expect, test } from "vitest";
import { sessionRef } from "@nodrail/sdk";
import { GET as standingRoute } from "@/app/api/v1/runtime/budgets/standing/route";
import { GET as budgetsRoute } from "@/app/api/v1/budgets/route";
import { withRuntime, withWorkspace } from "@/server/db/context";
import { TelemetryBudgets9999980000000 } from "@/server/db/migrations/9999980000000-TelemetryBudgets";
import { PersonWindowErasure9999980100000 } from "@/server/db/migrations/9999980100000-PersonWindowErasure";
import {
  budgetStatus,
  telemetryBudgetStatus,
} from "@/server/modules/budgets/read";
import { telemetryStanding } from "@/server/modules/budgets/telemetry-standing";
import { listLocalRuns } from "@/server/modules/reporting/list";
import { removeMember } from "@/server/modules/team/members";
import { runRefOf } from "@/server/modules/usage/sessions";
import {
  backendTestDatabase,
  revertMigrationsThrough,
  withMigrationScratch,
} from "../support/local-stack";
import { MACHINE, reportingToken, send, span } from "./reporting-world";
import { publish } from "./runs-world";
import {
  addMember,
  admin,
  createAgent,
  createWorkspace,
  issueToken,
  readerToken,
  useDatabase,
  workspaceWithToken,
  type TestAgent,
  type TestWorkspace,
} from "./world";

useDatabase();

const POLICY = `- required_engine_version: 6
- rule: Read anything
  tool: files
  operation: file.read
  resource: { kind: file, match: any }
  effect: allow
- budget: Run spend
  id: run-spend
  spend: { source: telemetry }
  limit: 2000
  per: run
  across: run
  models:
    - { model: "claude-opus-*", deny_subagents_at_percent: 50 }
- budget: Opus output per person per day
  id: opus-output
  tokens: { source: telemetry, types: [output], model: "claude-opus-*" }
  limit: 1000
  per: day
  timezone: UTC
  across: person
- budget: Environment tokens today
  id: env-tokens
  tokens: { source: telemetry }
  limit: 100000
  per: day
  timezone: UTC
  across: environment
- budget: Publications
  id: publications
  count: { tool: outbox, operation: publish }
  limit: 3
  per: run
`;

const RUN = "github.com/acme/app/feat-spend";
const SESSION = sessionRef("session-one");

type Point = {
  installation?: string | null;
  user?: string | null;
  session?: string;
  run?: string | null;
  signal?: "metric" | "log";
  model?: string;
  cost?: string;
  tokens?: { type: string; count: number };
  at?: Date;
  /**
   * A Codex response, whose cost Nodrail estimated at list prices, or, with
   * no cost, whose model has no known price.
   */
  codex?: boolean;
  /** A Codex token count kept before estimates, as the migration marked it. */
  historic?: boolean;
};

/** Where a point comes from: an event, or a cost or token counter. */
const sourceOf = (point: Point) =>
  point.codex
    ? "codex.sse_event"
    : (point.signal ?? "log") === "log"
      ? "claude_code.api_request"
      : point.cost
        ? "claude_code.cost.usage"
        : "claude_code.token.usage";

/** One measured usage point, as M1's ingest keeps it. */
async function usage(w: TestWorkspace, point: Point) {
  const at = point.at ?? new Date();
  const signal = point.signal ?? "log";
  const measure = point.tokens
    ? [point.tokens.type, point.tokens.count, null]
    : [null, null, point.cost ?? "0"];
  await admin.query(
    `INSERT INTO nodrail.usage_points
       (workspace_id, environment_id, installation_id, user_id, session_ref,
        run_ref, host, signal, source, model, token_type, tokens, cost_usd,
        temporality, window_start, window_end, grew_at, point_key, cost_source)
     VALUES ($1, $2, $3, $4, $5, $6, $16, $7, $8, $9, $10, $11, $12,
             $13, $14, $14, $14, $15, $17)`,
    [
      w.id,
      w.environmentId,
      point.installation ?? null,
      point.user ?? null,
      point.session ?? SESSION,
      point.run === undefined ? runRefOf(RUN) : point.run,
      signal,
      sourceOf(point),
      point.model ?? "claude-opus-4-1",
      ...measure,
      signal === "log" ? "event" : "delta",
      at,
      createHash("sha256").update(randomUUID()).digest("hex"),
      point.codex ? "codex" : "claude-code",
      point.historic
        ? "unpriced_historic"
        : point.codex
          ? point.cost
            ? "estimated"
            : "unpriced"
          : "reported",
    ],
  );
}

async function rig() {
  const { w, agent, token } = await workspaceWithToken();
  await publish(w, POLICY);
  return { w, agent, token };
}

/** The installation acts for this person, as an enrolled machine does. */
const actsFor = (agent: TestAgent, userId: string) =>
  admin.query(
    "UPDATE nodrail.installations SET enrollment_owner_id = $2 WHERE id = $1",
    [agent.installationId, userId],
  );

const standing = (token: string, query: Record<string, string> = {}) =>
  withRuntime(token, "budgets:reserve", (context) =>
    telemetryStanding(context, {
      run_ref: runRefOf(RUN),
      session: SESSION,
      ...query,
    }),
  );

const byId = (answer: Awaited<ReturnType<typeof standing>>, id: string) =>
  answer.budgets.find((budget) => budget.id === id)!;

describe("where telemetry budgets stand for a host's run", () => {
  test("nothing measured yet: every budget is ok, by its declared id", async () => {
    const { token } = await rig();
    const answer = await standing(token);
    expect(answer.budgets.map(({ id }) => id)).toEqual(
      expect.arrayContaining(["run-spend", "opus-output", "env-tokens"]),
    );
    expect(answer.budgets).toHaveLength(3);
    expect(byId(answer, "run-spend")).toEqual({
      id: "run-spend",
      name: "Run spend",
      unit: "usd_cents",
      used: 0,
      limit: 2000,
      state: "ok",
      window: { per: "run", across: "run", endsAt: null },
      measuredThrough: null,
    });
    expect(byId(answer, "env-tokens").window).toEqual({
      per: "day",
      across: "environment",
      endsAt: expect.stringMatching(/T00:00:00.000Z$/),
    });
  });

  test("a run's spend is its own installation's, in whole cents; at the limit it is used up", async () => {
    const { w, agent, token } = await rig();
    const other = await createAgent(w, "other");
    await usage(w, { installation: agent.installationId, cost: "12.004" });
    // The same branch on another machine is another run.
    await usage(w, { installation: other.installationId, cost: "50" });
    // Another run of this machine doesn't count either.
    await usage(w, {
      installation: agent.installationId,
      run: runRefOf("elsewhere"),
      cost: "50",
    });
    const first = byId(await standing(token), "run-spend");
    expect(first).toMatchObject({ used: 1200, state: "ok" });
    expect(first.measuredThrough).not.toBeNull();
    await usage(w, { installation: agent.installationId, cost: "8.13" });
    expect(byId(await standing(token), "run-spend")).toMatchObject({
      used: 2013,
      state: "exhausted",
    });
  });

  test("Codex's estimated cost counts against a spend budget like a reported one", async () => {
    const { w, agent, token } = await rig();
    await usage(w, { installation: agent.installationId, cost: "12" });
    await usage(w, {
      installation: agent.installationId,
      session: sessionRef("codex-conversation"),
      codex: true,
      model: "gpt-5.6-sol",
      cost: "8.5",
    });
    expect(byId(await standing(token), "run-spend")).toMatchObject({
      used: 2050,
      state: "exhausted",
    });
  });

  test("Codex usage kept before estimates holds no spend budget", async () => {
    const { w, agent, token } = await rig();
    await usage(w, { installation: agent.installationId, cost: "5" });
    await usage(w, {
      installation: agent.installationId,
      session: sessionRef("codex-conversation"),
      codex: true,
      historic: true,
      model: "gpt-5.6-sol",
      tokens: { type: "output", count: 1_000_000 },
    });
    const held = byId(await standing(token), "run-spend");
    expect(held).toMatchObject({ used: 500, state: "ok" });
    expect(held).not.toHaveProperty("unpricedTokens");
  });

  test("a spend budget holds once its window has usage with no known price", async () => {
    const { w, agent, token } = await rig();
    await usage(w, { installation: agent.installationId, cost: "5" });
    const codex = {
      installation: agent.installationId,
      session: sessionRef("codex-conversation"),
      codex: true,
      model: "gpt-5.1-codex",
    };
    expect(byId(await standing(token), "run-spend")).toMatchObject({
      used: 500,
      state: "ok",
    });
    // Tokens alone, from a model without a list price: what they cost is
    // unknown, so the budget can't say it isn't used up.
    await usage(w, { ...codex, tokens: { type: "output", count: 1_000_000 } });
    await usage(w, { ...codex, tokens: { type: "input", count: 250 } });
    const held = byId(await standing(token), "run-spend");
    expect(held).toMatchObject({
      used: 500,
      state: "exhausted",
      unpricedTokens: 1_000_250,
    });
    // A token budget counts them as it always did.
    const tokens = byId(await standing(token), "env-tokens");
    expect(tokens).toMatchObject({ used: 1_000_250, state: "exhausted" });
    expect(tokens).not.toHaveProperty("unpricedTokens");
  });

  test("a session that sent events counts by its events only, never twice", async () => {
    const { w, agent, token } = await rig();
    await usage(w, {
      installation: agent.installationId,
      signal: "metric",
      cost: "15",
    });
    expect(byId(await standing(token), "run-spend").used).toBe(1500);
    await usage(w, { installation: agent.installationId, cost: "3" });
    expect(byId(await standing(token), "run-spend").used).toBe(300);
  });

  test("the model lever: past its share, a subagent on its model is denied; another model is not", async () => {
    const { w, agent, token } = await rig();
    await usage(w, { installation: agent.installationId, cost: "9.99" });
    expect(
      byId(await standing(token, { model: "claude-opus-4-1" }), "run-spend")
        .state,
    ).toBe("ok");
    await usage(w, { installation: agent.installationId, cost: "0.01" });
    expect(
      byId(await standing(token, { model: "claude-opus-4-1" }), "run-spend"),
    ).toMatchObject({
      used: 1000,
      state: "lever",
      lever: { model: "claude-opus-*", atPercent: 50 },
    });
    const sonnet = byId(
      await standing(token, { model: "claude-sonnet-4-5" }),
      "run-spend",
    );
    expect(sonnet.state).toBe("ok");
    expect(sonnet).not.toHaveProperty("lever");
    // The main agent asks with no model: no lever applies to it.
    expect(byId(await standing(token), "run-spend").state).toBe("ok");
    // Claude Code's aliases name a family: `opus` is a claude-opus-* model.
    for (const model of ["opus", "opus[1m]", "opusplan"])
      expect(byId(await standing(token, { model }), "run-spend")).toMatchObject(
        { state: "lever", lever: { model: "claude-opus-*" } },
      );
    for (const model of ["sonnet", "haiku"])
      expect(byId(await standing(token, { model }), "run-spend").state).toBe(
        "ok",
      );
  });

  test("a person's day counts only their usage today, of the budget's types and model", async () => {
    const { w, agent, token } = await rig();
    await actsFor(agent, w.owner.userId);
    const someone = await addMember(w, "viewer");
    const output = (count: number, patch: Point = {}) =>
      usage(w, {
        user: w.owner.userId,
        tokens: { type: "output", count },
        ...patch,
      });
    await output(600);
    await output(900, { user: someone.userId });
    await output(900, { at: new Date(Date.now() - 2 * 86_400_000) });
    await output(900, { model: "claude-sonnet-4-5" });
    await usage(w, {
      user: w.owner.userId,
      tokens: { type: "input", count: 900 },
    });
    expect(byId(await standing(token), "opus-output")).toMatchObject({
      used: 600,
      state: "ok",
    });
    await output(400);
    expect(byId(await standing(token), "opus-output").state).toBe("exhausted");
    const [window] = await admin.query(
      `SELECT across, user_id, day, timezone, window_key FROM nodrail.budget_windows
       WHERE workspace_id = $1 AND across = 'person'`,
      [w.id],
    );
    expect(window).toMatchObject({
      across: "person",
      user_id: w.owner.userId,
      timezone: "UTC",
    });
    expect(window.window_key).toBe(
      `person:${w.owner.userId}:day:${window.day}`,
    );
  });

  test("a machine acting for nobody is counted as itself, with no person window", async () => {
    const { w, agent, token } = await rig();
    await usage(w, {
      installation: agent.installationId,
      tokens: { type: "output", count: 1000 },
    });
    expect(byId(await standing(token), "opus-output").state).toBe("exhausted");
    expect(
      await admin.query(
        "SELECT id FROM nodrail.budget_windows WHERE workspace_id = $1 AND across = 'person'",
        [w.id],
      ),
    ).toEqual([]);
  });

  test("the environment's day counts every run's tokens of every type", async () => {
    const { w, agent, token } = await rig();
    const other = await createAgent(w, "other");
    await usage(w, {
      installation: other.installationId,
      run: null,
      session: sessionRef("other"),
      tokens: { type: "cacheRead", count: 70_000 },
    });
    await usage(w, {
      installation: agent.installationId,
      tokens: { type: "input", count: 30_000 },
    });
    expect(byId(await standing(token), "env-tokens")).toMatchObject({
      used: 100_000,
      state: "exhausted",
    });
  });

  test("windows: a run's is kept once a connected run exists; the session joins the run", async () => {
    const { w, agent, token } = await rig();
    await standing(token);
    const runWindows = () =>
      admin.query(
        `SELECT window_key, run_id, run_key FROM nodrail.budget_windows
         WHERE workspace_id = $1 AND across = 'run'`,
        [w.id],
      );
    expect(await runWindows()).toEqual([]);
    const [run] = await admin.query(
      `INSERT INTO nodrail.runs (workspace_id, environment_id, installation_id, key)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [w.id, w.environmentId, agent.installationId, RUN],
    );
    await standing(token);
    await standing(token);
    expect(await runWindows()).toEqual([
      { window_key: `run:${run.id}`, run_id: run.id, run_key: null },
    ]);
    const [noted] = await admin.query(
      "SELECT run_ref, session_ref, run_id FROM nodrail.run_sessions WHERE workspace_id = $1",
      [w.id],
    );
    expect(noted).toEqual({
      run_ref: runRefOf(RUN),
      session_ref: SESSION,
      run_id: run.id,
    });
    // Telemetry budgets keep no reservations.
    expect(
      await admin.query(
        "SELECT id FROM nodrail.budget_reservations WHERE workspace_id = $1",
        [w.id],
      ),
    ).toEqual([]);
  });

  test("per-run windows of the environment and of a person name the run by its hash only", async () => {
    const { w, agent, token } = await workspaceWithToken();
    await actsFor(agent, w.owner.userId);
    await publish(
      w,
      `${POLICY.slice(0, POLICY.indexOf("- budget: Run spend"))}- budget: Run tokens
  id: run-tokens
  tokens: { source: telemetry }
  limit: 1000
  per: run
  across: environment
- budget: My run tokens
  id: my-run-tokens
  tokens: { source: telemetry }
  limit: 1000
  per: run
  across: person
`,
    );
    await standing(token);
    const windows = await admin.query(
      `SELECT window_key, run_key, user_id FROM nodrail.budget_windows
       WHERE workspace_id = $1 ORDER BY window_key`,
      [w.id],
    );
    const ref = runRefOf(RUN);
    expect(windows).toEqual([
      { window_key: `run-ref:${ref}`, run_key: null, user_id: null },
      {
        window_key: `run-ref:${ref}:person:${w.owner.userId}`,
        run_key: null,
        user_id: w.owner.userId,
      },
    ]);
    expect(JSON.stringify(windows)).not.toContain("acme");
  });

  test("a call with no run counts nothing against a run's budget", async () => {
    const { w, agent } = await rig();
    await usage(w, { installation: agent.installationId, cost: "30" });
    const token = await issueToken(w, agent);
    const answer = await withRuntime(token, "budgets:reserve", (context) =>
      telemetryStanding(context, {}),
    );
    expect(byId(answer, "run-spend")).toMatchObject({ used: 0, state: "ok" });
  });

  test("with no telemetry budgets the answer is empty", async () => {
    const { w, token } = await workspaceWithToken();
    await publish(
      w,
      POLICY.slice(0, POLICY.indexOf("- budget: Run spend")).replace(
        "version: 6",
        "version: 5",
      ),
    );
    expect(await standing(token)).toEqual({ budgets: [] });
  });
});

describe("the standing route", () => {
  const get = (token: string | null, query: string) =>
    standingRoute(
      new NextRequest(
        `https://test.invalid/api/v1/runtime/budgets/standing?${query}`,
        { headers: token ? { authorization: `Bearer ${token}` } : {} },
      ),
      { params: Promise.resolve({}) },
    );

  test("answers a host credential with the standing, and nobody else", async () => {
    const { token } = await rig();
    const query = new URLSearchParams({
      run_ref: runRefOf(RUN),
      session: SESSION,
      model: "claude-opus-4-1[1m]",
    });
    const answer = await get(token, query.toString());
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toContain("no-store");
    expect((await answer.json()).budgets).toHaveLength(3);
    expect((await get(null, query.toString())).status).toBe(401);
  });

  test("refuses a malformed session, model, run hash, a raw run key or an unknown parameter", async () => {
    const { token } = await rig();
    for (const query of [
      "session=nope",
      "model=claude%20opus",
      "run_ref=nope",
      // The raw key never travels in a URL, so it isn't a parameter.
      `run=${encodeURIComponent(RUN)}`,
      "prompt=secret",
    ])
      expect((await get(token, query)).status).toBe(422);
  });
});

describe("the console's Budgets page", () => {
  test("admins see every window's standing; numeric budgets stay apart", async () => {
    const { w, agent } = await rig();
    await actsFor(agent, w.owner.userId);
    await usage(w, {
      installation: agent.installationId,
      user: w.owner.userId,
      cost: "25",
    });
    await usage(w, {
      installation: agent.installationId,
      user: w.owner.userId,
      tokens: { type: "output", count: 10 },
    });
    const status = await withWorkspace(w.owner, w.id, (context) =>
      budgetStatus(context, "development"),
    );
    expect(status.limits.map(({ name }) => name)).toEqual(["Publications"]);
    const spend = status.telemetry.filter(({ id }) => id === "run-spend");
    expect(spend).toEqual([
      expect.objectContaining({
        used: 2500,
        state: "exhausted",
        scope: `run ${runRefOf(RUN).slice(0, 8)}`,
      }),
    ]);
    expect(
      status.telemetry.find(({ id }) => id === "opus-output"),
    ).toMatchObject({ used: 10, scope: "Owner", state: "ok" });
    expect(
      status.telemetry.find(({ id }) => id === "env-tokens"),
    ).toMatchObject({ used: 10, scope: null });
    // A connected run is named by its key.
    await admin.query(
      `INSERT INTO nodrail.runs (workspace_id, environment_id, installation_id, key)
       VALUES ($1, $2, $3, $4)`,
      [w.id, w.environmentId, agent.installationId, RUN],
    );
    const named = await withWorkspace(w.owner, w.id, (context) =>
      telemetryBudgetStatus(context, "development"),
    );
    expect(named.budgets).toBe(3);
    expect(named.standings.find(({ id }) => id === "run-spend")?.scope).toBe(
      RUN,
    );
  });

  test("past a lever's share, the console says which lever, whatever model asked", async () => {
    const { w, agent } = await rig();
    await usage(w, { installation: agent.installationId, cost: "12" });
    const status = await withWorkspace(w.owner, w.id, (context) =>
      telemetryBudgetStatus(context, "development"),
    );
    expect(status.standings.find(({ id }) => id === "run-spend")).toMatchObject(
      {
        used: 1200,
        state: "lever",
        lever: { model: "claude-opus-*", atPercent: 50 },
      },
    );
  });

  test("a person's window from a machine acting for nobody shows as that machine, as the hook counts it", async () => {
    const { w, agent, token } = await rig();
    await usage(w, {
      installation: agent.installationId,
      tokens: { type: "output", count: 700 },
    });
    expect(byId(await standing(token), "opus-output").used).toBe(700);
    const status = await withWorkspace(w.owner, w.id, (context) =>
      telemetryBudgetStatus(context, "development"),
    );
    expect(
      status.standings.find(({ id }) => id === "opus-output"),
    ).toMatchObject({
      used: 700,
      scope: `Machine ${agent.key}-dev, acting for nobody`,
    });
  });

  test("a budget with nothing measured shows one empty standing; a viewer sees none", async () => {
    const { w } = await rig();
    const status = await withWorkspace(w.owner, w.id, (context) =>
      telemetryBudgetStatus(context, "development"),
    );
    expect(status.standings.map(({ id, used }) => [id, used])).toEqual([
      ["run-spend", 0],
      ["opus-output", 0],
      ["env-tokens", 0],
    ]);
    const viewer = await addMember(w, "viewer");
    expect(
      await withWorkspace(viewer, w.id, (context) =>
        telemetryBudgetStatus(context, "development"),
      ),
    ).toEqual({ budgets: 3, standings: [] });
    expect(
      (
        await withWorkspace(viewer, w.id, (context) =>
          budgetStatus(context, "development"),
        )
      ).telemetry,
    ).toEqual([]);
  });

  test("GET /api/v1/budgets carries them in snake_case", async () => {
    const { w } = await rig();
    const secret = await readerToken(w);
    const answer = await budgetsRoute(
      new NextRequest(
        "https://test.invalid/api/v1/budgets?environment=development",
        { headers: { authorization: `Bearer ${secret}` } },
      ),
      { params: Promise.resolve({}) },
    );
    expect(answer.status).toBe(200);
    const body = await answer.json();
    expect(body.telemetry[0]).toMatchObject({
      id: "run-spend",
      measured_through: null,
      window: { per: "run", across: "run", ends_at: null },
    });
  });
});

describe("isolation", () => {
  test("another workspace sees none of the windows, and counts none of the usage", async () => {
    const { w, agent, token } = await rig();
    await actsFor(agent, w.owner.userId);
    await usage(w, {
      installation: agent.installationId,
      user: w.owner.userId,
      tokens: { type: "output", count: 1000 },
    });
    await standing(token);
    const other = await createWorkspace();
    await publish(other, POLICY);
    const otherAgent = await createAgent(other, "bot");
    const otherToken = await issueToken(other, otherAgent);
    expect(byId(await standing(otherToken), "opus-output").used).toBe(0);
    const seen = await withWorkspace(other.owner, other.id, (context) =>
      context.manager.query("SELECT workspace_id FROM nodrail.budget_windows"),
    );
    expect(
      seen.every(
        (row: { workspace_id: string }) => row.workspace_id === other.id,
      ),
    ).toBe(true);
    const mine = await withWorkspace(w.owner, w.id, (context) =>
      context.manager.query(
        "SELECT across FROM nodrail.budget_windows WHERE across = 'person'",
      ),
    );
    expect(mine).toHaveLength(1);
  });
});

describe("removing a person", () => {
  test("takes their person windows with them", async () => {
    const { w, agent, token } = await rig();
    const someone = await addMember(w, "viewer");
    await actsFor(agent, someone.userId);
    await standing(token);
    const theirs = () =>
      admin.query(
        "SELECT id FROM nodrail.budget_windows WHERE workspace_id = $1 AND user_id = $2",
        [w.id, someone.userId],
      );
    expect(await theirs()).toHaveLength(1);
    await withWorkspace(w.owner, w.id, (context) =>
      removeMember(context, someone.userId),
    );
    expect(await theirs()).toEqual([]);
  });

  test("the app can delete a person's window and no other", async () => {
    const { w, token } = await rig();
    await standing(token);
    const kept = () =>
      admin.query(
        "SELECT across FROM nodrail.budget_windows WHERE workspace_id = $1",
        [w.id],
      );
    expect(await kept()).toEqual([{ across: "environment" }]);
    await withWorkspace(w.owner, w.id, (context) =>
      context.manager.query(
        "DELETE FROM nodrail.budget_windows WHERE workspace_id = $1",
        [w.id],
      ),
    );
    expect(await kept()).toEqual([{ across: "environment" }]);
  });
});

describe("budget run events are reported, not rejected", () => {
  test("budget and connection call events are kept with their amounts and states, never a raw key", async () => {
    const w = await createWorkspace();
    const token = await reportingToken(w, w.owner);
    const RUN_REF = "e".repeat(32);
    const event = (type: string, extra: Record<string, string>) =>
      span("nodrail.run.event", {
        "nodrail.machine": MACHINE,
        "nodrail.host": "claude-code",
        "nodrail.run": RUN_REF,
        "nodrail.run.event": type,
        "nodrail.agent": "main",
        ...extra,
      });
    const call = "c".repeat(32);
    const answer = await send(token, [
      event("budget.reserved", {
        "nodrail.budget": "publications",
        "nodrail.amount": "3",
        "nodrail.unit": "calls",
        "nodrail.tool": "outbox",
        "nodrail.operation": "publish",
        "nodrail.call": call,
      }),
      event("budget.settled", {
        "nodrail.state": "consumed",
        "nodrail.call": call,
      }),
      event("budget.measured", {
        "nodrail.measured.path": "result.count",
        "nodrail.amount": "2",
        "nodrail.tool": "outbox",
        "nodrail.operation": "publish",
        "nodrail.call": call,
      }),
      event("connection.call", {
        "nodrail.tool": "files",
        "nodrail.operation": "search",
      }),
      event("action", {
        "nodrail.tool": "outbox",
        "nodrail.operation": "publish",
        "nodrail.outcome": "allow",
      }),
      // A malformed budget event is still rejected.
      event("budget.settled", { "nodrail.state": "maybe" }),
    ]);
    expect(answer.status).toBe(200);
    const kept = await admin.query(
      `SELECT run_event, tool, operation, details FROM nodrail.reported_events
       WHERE workspace_id = $1 ORDER BY run_event`,
      [w.id],
    );
    expect(kept).toEqual([
      expect.objectContaining({ run_event: "action" }),
      {
        run_event: "budget.measured",
        tool: "outbox",
        operation: "publish",
        details: { amount: 2, measuredPath: "result.count", call },
      },
      {
        run_event: "budget.reserved",
        tool: "outbox",
        operation: "publish",
        details: {
          budget: "publications",
          amount: 3,
          unit: "calls",
          call,
        },
      },
      {
        run_event: "budget.settled",
        tool: null,
        operation: null,
        details: { state: "consumed", call },
      },
      {
        run_event: "connection.call",
        tool: "files",
        operation: "search",
        details: {},
      },
    ]);
    // The local run still reads as one run with its one action.
    const runs = await withWorkspace(w.owner, w.id, (context) =>
      listLocalRuns(context, "development"),
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      actions: { allowed: 1, denied: 0, other: 0 },
      steps: [],
    });
  });
});

test("the migration goes down and up: person windows, and their checks", async () => {
  await withMigrationScratch(
    `${backendTestDatabase().database}_budgets`,
    [TelemetryBudgets9999980000000, PersonWindowErasure9999980100000],
    async ({ owner, seed, ownerUrl }) => {
      const column = () =>
        seed.query(
          `SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'nodrail' AND table_name = 'budget_windows'
             AND column_name = 'user_id'`,
        );
      const window = (across: string, user: string | null) =>
        seed.query(
          `INSERT INTO nodrail.budget_windows
             (workspace_id, environment_id, budget_key, window_key, per, across,
              ${user === null ? "" : "user_id, "}day, timezone, starts_at, ends_at, unit)
           VALUES ($1, $2, 'b', $3, 'day', $4, ${user === null ? "" : "$5, "}
             '2026-11-28', 'UTC', '2026-11-28T00:00Z', '2026-11-29T00:00Z', 'tokens')`,
          [
            randomUUID(),
            randomUUID(),
            randomUUID(),
            across,
            ...(user === null ? [] : [user]),
          ],
        );
      revertMigrationsThrough(ownerUrl, "TelemetryBudgets");
      expect(await column()).toEqual([]);
      await seed.query("SET session_replication_role = replica");
      await expect(window("person", null)).rejects.toThrow(
        /budget_windows_window/,
      );
      await owner.runMigrations();
      expect(await column()).toHaveLength(1);
      await window("person", randomUUID());
      await expect(window("person", null)).rejects.toThrow(
        /budget_windows_scope/,
      );
      await expect(window("environment", randomUUID())).rejects.toThrow(
        /budget_windows_scope/,
      );
      // Run events of every kind are accepted from here on.
      const definition = await seed.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
         WHERE conname = 'reported_events_run_event'`,
      );
      expect(definition[0].def).toContain("budget.measured");
      // The app may delete a person's window only.
      const erasure = () =>
        seed.query(
          `SELECT has_table_privilege('nodrail_app', 'nodrail.budget_windows', 'DELETE') AS may,
                  EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'budget_windows'
                            AND policyname = 'person_erasure') AS policy`,
        );
      expect(await erasure()).toEqual([{ may: true, policy: true }]);
      await owner.undoLastMigration();
      expect(await erasure()).toEqual([{ may: false, policy: false }]);
      // Down takes the person windows and the column out.
      await owner.undoLastMigration();
      expect(await column()).toEqual([]);
      expect(
        await seed.query(
          "SELECT 1 FROM nodrail.budget_windows WHERE across = 'person'",
        ),
      ).toEqual([]);
      await owner.runMigrations();
    },
  );
});
