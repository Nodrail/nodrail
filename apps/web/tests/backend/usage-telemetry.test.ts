// Native agent telemetry becomes measured usage (M1): Claude Code's
// counters and api_request events and Codex's completed responses are
// kept once each, by the credential's workspace, environment and person,
// with nothing a person or agent wrote; everything else is dropped. A
// session's usage joins its run through run_sessions, and a session that
// sent events is counted by its events only.
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { describe, expect, test } from "vitest";
import { sessionRef } from "@nodrail/sdk";
import { GET as access } from "@/app/api/v1/runtime/access/route";
import { GET as runUsageRoute } from "@/app/api/v1/runs/[id]/usage/route";
import { GET as spendRoute } from "@/app/api/v1/insights/spend/route";
import * as metricsRoute from "@/app/api/v1/otlp/v1/metrics/route";
import { MAX_USAGE_POINTS_PER_EXPORT } from "@/contracts/v1/telemetry";
import { withWorkspace } from "@/server/db/context";
import { toWire } from "@/server/public-api/wire";
import { applyRetention } from "@/server/maintenance/retention";
import { listLocalRuns } from "@/server/modules/reporting/list";
import { getRunSummary, listRuns } from "@/server/modules/runs";
import { removeMember } from "@/server/modules/team/members";
import { spendBreakdown } from "@/server/modules/usage/reads";
import { runRefOf } from "@/server/modules/usage/sessions";
import { MACHINE, reportingToken, send, span } from "./reporting-world";
import {
  CLAUDE_SESSION,
  CODEX_CONVERSATION,
  editAttributes,
  fixture,
  sendLogs,
  sendMetrics,
  withResource,
  type Body,
} from "./usage-world";
import {
  addMember,
  admin,
  createAgent,
  createWorkspace,
  issueToken,
  useDatabase,
  workspaceWithToken,
  type TestWorkspace,
} from "./world";

useDatabase();

const SESSION = sessionRef(CLAUDE_SESSION);
const PROJECT = "5c2a1f3e-7b8d-4c9a-8e1f-2a3b4c5d6e7f";

type Row = Record<string, any>;
const rows = async (workspaceId: string): Promise<Row[]> =>
  admin.query(
    `SELECT * FROM nodrail.usage_points WHERE workspace_id = $1
     ORDER BY source, model, token_type NULLS FIRST, window_start`,
    [workspaceId],
  );

const delta = () => fixture("claude-code-metrics-delta.json");

/** The six delta points kept in the workspace's own environment, by its owner. */
async function placedAs(w: TestWorkspace, expected: Row) {
  const kept = await rows(w.id);
  expect(kept).toHaveLength(6);
  for (const row of kept)
    expect(row).toMatchObject({
      environment_id: w.environmentId,
      user_id: w.owner.userId,
      ...expected,
    });
}

/** Everything a person or agent wrote, or that names them or the machine. */
const FORBIDDEN = [
  "dev@example.test",
  "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b",
  "user_01BWBeN28example",
  "1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d",
  "9e8d7c6b5a49382716",
  "iTerm.app",
  "dev-laptop",
  "secret thing",
  "cat .env",
  "SECRET=1",
  "rotate the api key",
  "Overloaded",
  "req_011C",
  CLAUDE_SESSION,
  CODEX_CONVERSATION,
];
const nothingForbidden = (kept: Row[]) => {
  const stored = JSON.stringify(kept);
  for (const value of FORBIDDEN) expect(stored).not.toContain(value);
};

const tokensOf = (kept: Row[], source: string) =>
  Object.fromEntries(
    kept
      .filter((row) => row.source === source && row.token_type)
      .map((row) => [`${row.model}/${row.token_type}`, Number(row.tokens)]),
  );

/** Every counter point of the export is rejected, and nothing kept. */
async function allRejected(w: TestWorkspace, token: string, body: Body) {
  const answer = await sendMetrics(token, body, "json");
  expect(answer.json().partialSuccess.rejectedDataPoints).toBe("6");
  expect(await rows(w.id)).toHaveLength(0);
}

/** `GET /insights/spend` with a read token, as JSON. */
const spendOverHttp = async (w: TestWorkspace, query: string) =>
  (
    await spendRoute(
      new NextRequest(`https://test.invalid/api/v1/insights/spend?${query}`, {
        headers: { authorization: `Bearer ${await readToken(w)}` },
      }),
      { params: Promise.resolve({}) },
    )
  ).json();

describe("Claude Code metrics", () => {
  test.each(["protobuf", "json"] as const)(
    "the cost and token counters are kept, and nothing else (%s)",
    async (protocol) => {
      const { w, token, agent } = await workspaceWithToken();
      const answer = await sendMetrics(token, delta(), protocol);
      expect(answer.status).toBe(200);
      if (protocol === "json") expect(answer.json()).toEqual({});
      else {
        expect(answer.type).toBe("application/x-protobuf");
        expect(answer.bytes.length).toBe(0);
      }
      const kept = await rows(w.id);
      // Two cost points and four token types; session and lines counts dropped.
      expect(kept).toHaveLength(6);
      expect(new Set(kept.map((row) => row.source))).toEqual(
        new Set(["claude_code.cost.usage", "claude_code.token.usage"]),
      );
      expect(
        kept
          .filter((row) => row.source === "claude_code.cost.usage")
          .map((row) => [
            row.model,
            row.cost_usd,
            row.agent_scope,
            row.agent_name,
          ]),
      ).toEqual([
        ["claude-opus-4-5", "0.0425000000", "main", null],
        ["claude-sonnet-4-5", "0.0075000000", "subagent", "explore"],
      ]);
      expect(tokensOf(kept, "claude_code.token.usage")).toEqual({
        "claude-opus-4-5/input": 1200,
        "claude-opus-4-5/output": 800,
        "claude-opus-4-5/cacheRead": 30000,
        "claude-opus-4-5/cacheCreation": 2000,
      });
      for (const row of kept)
        expect(row).toMatchObject({
          environment_id: w.environmentId,
          installation_id: agent.installationId,
          agent_id: agent.id,
          session_ref: SESSION,
          run_ref: null,
          host: "claude-code",
          signal: "metric",
          temporality: "delta",
        });
      nothingForbidden(kept);
    },
  );

  test("a re-sent delta export adds nothing", async () => {
    const { w, token } = await workspaceWithToken();
    const body = delta();
    await sendMetrics(token, body);
    await sendMetrics(token, body, "json");
    expect(await rows(w.id)).toHaveLength(6);
  });

  test("cumulative totals: one row per series and start, the latest wins", async () => {
    const { w, token } = await workspaceWithToken();
    const now = Date.now();
    const first = fixture(
      "claude-code-metrics-cumulative-1.json",
      120_000,
      now,
    );
    const second = fixture(
      "claude-code-metrics-cumulative-2.json",
      120_000,
      now,
    );
    await sendMetrics(token, first);
    await sendMetrics(token, second);
    // An earlier total arriving late changes nothing.
    await sendMetrics(token, first, "json");
    let kept = await rows(w.id);
    expect(kept).toHaveLength(6);
    expect(tokensOf(kept, "claude_code.token.usage")).toMatchObject({
      "claude-opus-4-5/input": 2500,
      "claude-opus-4-5/output": 1700,
    });
    expect(
      kept.find((row) => row.model === "claude-opus-4-5" && !row.token_type)!
        .cost_usd,
    ).toBe("0.0900000000");
    // A total that rose grew at the later export's end; one that stayed
    // (cacheCreation, 2000 in both) grew when it was first kept.
    const grew = (type: string) => {
      const row = kept.find((each) => each.token_type === type)!;
      return [row.grew_at.getTime(), row.window_end.getTime()];
    };
    const [inputGrew, end] = grew("input");
    expect(inputGrew).toBe(end);
    const [stayedGrew, stayedEnd] = grew("cacheCreation");
    expect(stayedEnd).toBe(end);
    expect(stayedGrew).toBe(end - 60_000);
    // A restarted process starts again: a row of its own.
    const restarted = fixture(
      "claude-code-metrics-cumulative-1.json",
      30_000,
      now,
    );
    await sendMetrics(token, restarted);
    kept = await rows(w.id);
    expect(kept).toHaveLength(12);
    expect(kept.every((row) => row.temporality === "cumulative")).toBe(true);
  });

  test("a matching point that can't be read is rejected; the rest kept", async () => {
    const { w, token } = await workspaceWithToken();
    // One cost point loses its session: Nodrail can't place it.
    const body = delta();
    const cost = body.resourceMetrics[0].scopeMetrics[0].metrics[1];
    cost.sum.dataPoints[0].attributes =
      cost.sum.dataPoints[0].attributes.filter(
        (pair: Body) => pair.key !== "session.id",
      );
    // And a token point has a type Nodrail doesn't know.
    const tokens = body.resourceMetrics[0].scopeMetrics[0].metrics[2];
    tokens.sum.dataPoints[0].attributes.push({
      key: "type",
      value: { stringValue: "reasoning" },
    });
    tokens.sum.dataPoints[0].attributes =
      tokens.sum.dataPoints[0].attributes.filter(
        (pair: Body, at: number, all: Body[]) =>
          pair.key !== "type" || at === all.length - 1,
      );
    const json = await sendMetrics(token, body, "json");
    expect(json.json()).toEqual({
      partialSuccess: {
        rejectedDataPoints: "2",
        errorMessage: expect.any(String),
      },
    });
    const proto = await sendMetrics(token, body);
    // ExportMetricsServiceResponse { partial_success 1 { rejected 1 = 2 } }
    expect(Array.from(proto.bytes.slice(0, 4))).toEqual([
      0x0a,
      proto.bytes[1],
      0x08,
      2,
    ]);
    expect(await rows(w.id)).toHaveLength(4);
  });

  test("a gauge or a sum with no temporality is rejected, not guessed", async () => {
    const { w, token } = await workspaceWithToken();
    const body = delta();
    const metricsList = body.resourceMetrics[0].scopeMetrics[0].metrics;
    metricsList[1] = {
      name: metricsList[1].name,
      gauge: { dataPoints: metricsList[1].sum.dataPoints },
    };
    metricsList[2].sum.aggregationTemporality = 0;
    await allRejected(w, token, body);
  });

  test("a cumulative point without its start is rejected, so a re-send never adds its total again", async () => {
    const { w, token } = await workspaceWithToken();
    const body = fixture("claude-code-metrics-cumulative-1.json");
    for (const metric of body.resourceMetrics[0].scopeMetrics[0].metrics)
      for (const point of metric.sum.dataPoints) delete point.startTimeUnixNano;
    expect((await sendMetrics(token, body)).status).toBe(200);
    await allRejected(w, token, body);
    // Sent again, still nothing.
    await allRejected(w, token, body);
  });
});

describe("events", () => {
  test.each(["protobuf", "json"] as const)(
    "Claude Code's api_request is kept by measure; prompts and tool content are not (%s)",
    async (protocol) => {
      const { w, token } = await workspaceWithToken();
      const answer = await sendLogs(
        token,
        fixture("claude-code-logs.json"),
        protocol,
      );
      expect(answer.status).toBe(200);
      if (protocol === "json") expect(answer.json()).toEqual({});
      const kept = await rows(w.id);
      // Three requests: cost and four token types each.
      expect(kept).toHaveLength(15);
      expect(
        Object.fromEntries(
          kept
            .filter((row) => !row.token_type)
            .map((row) => [
              row.model,
              [row.cost_usd, row.agent_scope, row.agent_name],
            ]),
        ),
      ).toEqual({
        "claude-opus-4-5": ["0.0425000000", "main", null],
        "claude-sonnet-4-5": ["0.0075000000", "subagent", "explore"],
        "claude-haiku-4-5": ["0.0004000000", "auxiliary", null],
      });
      expect(tokensOf(kept, "claude_code.api_request")).toMatchObject({
        "claude-opus-4-5/cacheRead": 30000,
        "claude-sonnet-4-5/output": 150,
      });
      for (const row of kept)
        expect(row).toMatchObject({
          signal: "log",
          temporality: "event",
          session_ref: SESSION,
        });
      nothingForbidden(kept);
      // A re-sent export adds nothing.
      await sendLogs(token, fixture("claude-code-logs.json"));
      expect(await rows(w.id)).toHaveLength(15);
    },
  );

  test("a headless main thread (query_source sdk) is main; agent:* without agent_id is a subagent", async () => {
    const { w, token } = await workspaceWithToken();
    // As `claude -p`, the Agent SDK and CI send them, and a subagent from a
    // version that did not yet send agent_id.
    const body = editAttributes(fixture("claude-code-logs.json"), (list) =>
      list
        .filter((pair) => pair.key !== "agent_id")
        .map((pair) =>
          pair.key !== "query_source"
            ? pair
            : pair.value.stringValue === "repl_main_thread"
              ? { key: pair.key, value: { stringValue: "sdk" } }
              : pair.value.stringValue === "Explore"
                ? {
                    key: pair.key,
                    value: { stringValue: "agent:builtin:general-purpose" },
                  }
                : pair,
        ),
    );
    expect((await sendLogs(token, body, "json")).status).toBe(200);
    expect(
      Object.fromEntries(
        (await rows(w.id))
          .filter((row) => !row.token_type)
          .map((row) => [row.model, row.agent_scope]),
      ),
    ).toEqual({
      "claude-opus-4-5": "main",
      "claude-sonnet-4-5": "subagent",
      "claude-haiku-4-5": "auxiliary",
    });
  });

  test("Codex's completed responses: uncached input, cached input, output; no cost", async () => {
    const { w, token } = await workspaceWithToken();
    const answer = await sendLogs(token, fixture("codex-logs.json"), "json");
    expect(answer.json()).toEqual({});
    const kept = await rows(w.id);
    expect(tokensOf(kept, "codex.sse_event")).toEqual({
      "gpt-5.1-codex/input": 3000,
      "gpt-5.1-codex/cacheRead": 6000,
      "gpt-5.1-codex/output": 1200,
    });
    expect(kept.every((row) => row.cost_usd === null)).toBe(true);
    // gpt-5.1-codex has no list price: its tokens are unpriced.
    expect(new Set(kept.map((row) => row.cost_source))).toEqual(
      new Set(["unpriced"]),
    );
    expect(kept[0]).toMatchObject({
      host: "codex",
      session_ref: sessionRef(CODEX_CONVERSATION),
    });
    nothingForbidden(kept);
    // Codex tokens kept before estimates (the migration marks them so)
    // read as unpriced too.
    await admin.query(
      `UPDATE nodrail.usage_points SET cost_source = 'unpriced_historic'
       WHERE workspace_id = $1`,
      [w.id],
    );
    expect(await spendOverHttp(w, "range=24h&by=model")).toMatchObject({
      rows: [{ cost_usd: null, unpriced_tokens: 10_200 }],
    });
  });

  test("a Codex response on a model with a list price gets its cost estimated, once", async () => {
    const { w, token } = await workspaceWithToken();
    const body = editAttributes(fixture("codex-logs.json"), (list) =>
      list.map((pair) =>
        pair.key === "model"
          ? { key: pair.key, value: { stringValue: "gpt-5.6-sol" } }
          : pair,
      ),
    );
    for (const protocol of ["json", "protobuf"] as const)
      expect((await sendLogs(token, body, protocol)).status).toBe(200);
    const kept = await rows(w.id);
    // gpt-5.6-sol: 3000 × $5 + 6000 × $0.50 + 1200 × $30, per million.
    expect(
      kept.map((row) => [row.token_type, row.cost_usd, row.cost_source]),
    ).toEqual([
      [null, "0.0540000000", "estimated"],
      ["cacheRead", null, "reported"],
      ["input", null, "reported"],
      ["output", null, "reported"],
    ]);
    const spend = await withWorkspace(w.owner, w.id, (context) =>
      spendBreakdown(context, "development", "24h", "model"),
    );
    expect(spend.rows).toEqual([
      expect.objectContaining({
        key: "gpt-5.6-sol",
        costUsd: "0.054",
        estimatedCostUsd: "0.054",
      }),
    ]);
    expect(await spendOverHttp(w, "range=24h&by=model")).toMatchObject({
      rows: [
        {
          cost_usd: "0.054",
          estimated_cost_usd: "0.054",
          unpriced_tokens: 0,
        },
      ],
    });
  });

  test("an estimate needs a cost: the table refuses one without", async () => {
    const { w, token } = await workspaceWithToken();
    await sendLogs(token, fixture("codex-logs.json"), "json");
    await expect(
      admin.query(
        `UPDATE nodrail.usage_points SET cost_source = 'estimated'
         WHERE workspace_id = $1 AND token_type IS NOT NULL`,
        [w.id],
      ),
    ).rejects.toThrow(/usage_points_cost_source/);
    await expect(
      admin.query(
        `UPDATE nodrail.usage_points SET cost_source = 'guessed'
         WHERE workspace_id = $1`,
        [w.id],
      ),
    ).rejects.toThrow(/usage_points_cost_source/);
    // Claude Code's own costs and tokens, as before, are reported; a cost
    // is never unpriced.
    await sendMetrics(token, delta());
    expect(
      new Set(
        (await rows(w.id))
          .filter((row) => row.host === "claude-code")
          .map((row) => row.cost_source),
      ),
    ).toEqual(new Set(["reported"]));
    await expect(
      admin.query(
        `UPDATE nodrail.usage_points SET cost_source = 'unpriced'
         WHERE workspace_id = $1 AND cost_usd IS NOT NULL`,
        [w.id],
      ),
    ).rejects.toThrow(/usage_points_cost_source/);
  });

  test("Codex responses with only an observed time are each kept", async () => {
    const { w, token } = await workspaceWithToken();
    const body = fixture("codex-logs.json");
    const records = body.resourceLogs[0].scopeLogs[0].logRecords as Body[];
    const completed = records.find((record) =>
      record.attributes.some(
        (pair: Body) =>
          pair.key === "event.kind" &&
          pair.value.stringValue === "response.completed",
      ),
    )!;
    // Two responses in one conversation; the exporter set no record time.
    const second = structuredClone(completed);
    second.observedTimeUnixNano = String(
      BigInt(completed.observedTimeUnixNano) + 5_000_000_000n,
    );
    delete completed.timeUnixNano;
    delete second.timeUnixNano;
    records.push(second);
    for (const protocol of ["json", "protobuf"] as const)
      expect((await sendLogs(token, body, protocol)).status).toBe(200);
    expect(tokensOf(await rows(w.id), "codex.sse_event")).toEqual({
      "gpt-5.1-codex/input": 3000,
      "gpt-5.1-codex/cacheRead": 6000,
      "gpt-5.1-codex/output": 1200,
    });
    const kept = await rows(w.id);
    // Three measures each, both responses, once each despite the re-send.
    expect(kept).toHaveLength(6);
    expect(new Set(kept.map((row) => row.window_end.toISOString())).size).toBe(
      2,
    );
  });

  test("an api_request with unreadable counts is rejected whole", async () => {
    const { w, token } = await workspaceWithToken();
    const body = editAttributes(fixture("claude-code-logs.json"), (list) =>
      list.map((pair) =>
        pair.key === "output_tokens" && pair.value.intValue === "150"
          ? { key: pair.key, value: { stringValue: "many" } }
          : pair,
      ),
    );
    const answer = await sendLogs(token, body, "json");
    expect(answer.json().partialSuccess).toEqual({
      rejectedLogRecords: "1",
      errorMessage: expect.any(String),
    });
    expect(await rows(w.id)).toHaveLength(10);
  });
});

describe("who sends it", () => {
  test("no credential, an unknown kind, or a credential without the scope", async () => {
    const { token } = await workspaceWithToken();
    expect((await sendMetrics(null, delta())).status).toBe(401);
    expect((await sendMetrics("ndx_nothing", delta())).status).toBe(401);
    expect((await sendMetrics(`${token.slice(0, -2)}xx`, delta())).status).toBe(
      401,
    );
    await admin.query(
      `UPDATE nodrail.installation_credentials
       SET scopes = array_remove(scopes, 'telemetry:write')
       WHERE public_prefix = $1`,
      [token.split("_")[1]],
    );
    expect((await sendMetrics(token, delta())).status).toBe(403);
  });

  test("a body that isn't an export, or too many points, is refused", async () => {
    const { w, token } = await workspaceWithToken();
    const broken = await sendLogs(token, { resourceSpans: [] }, "json");
    expect(broken.status).toBe(422);
    const body = delta();
    const points = body.resourceMetrics[0].scopeMetrics[0].metrics[0].sum;
    points.dataPoints = Array.from(
      { length: MAX_USAGE_POINTS_PER_EXPORT },
      () => points.dataPoints[0],
    );
    expect((await sendMetrics(token, body, "json")).status).toBe(422);
    expect(await rows(w.id)).toHaveLength(0);
  });

  test("a machine credential places points itself, whatever the resource says", async () => {
    const { w, token, agent } = await workspaceWithToken();
    await admin.query(
      `UPDATE nodrail.installations SET enrollment_owner_id = $2,
         enrollment_project_id = $3 WHERE id = $1`,
      [agent.installationId, w.owner.userId, PROJECT],
    );
    const other = await createWorkspace();
    await sendMetrics(
      token,
      withResource(delta(), {
        "nodrail.environment": "production",
        "nodrail.project.id": randomUUID(),
        "nodrail.workspace": other.id,
      }),
    );
    await placedAs(w, { project_id: PROJECT });
    expect(await rows(other.id)).toHaveLength(0);
  });

  test("a personal token: its person, the resource's environment and project", async () => {
    const w = await createWorkspace();
    const secret = await reportingToken(w, w.owner);
    // The workspace knows the project from its reports.
    await send(
      secret,
      [
        span("nodrail.run.event", {
          "nodrail.machine": MACHINE,
          "nodrail.host": "claude-code",
          "nodrail.run": "e".repeat(32),
          "nodrail.run.event": "step.started",
          "nodrail.agent": "dev",
          "nodrail.step": "s1",
        }),
      ],
      { projectId: PROJECT },
    );
    await sendMetrics(
      secret,
      withResource(delta(), { "nodrail.project.id": PROJECT }),
    );
    await placedAs(w, {
      installation_id: null,
      agent_id: null,
      project_id: PROJECT,
    });
    // An environment that isn't there places nothing: each point is refused.
    const answer = await sendLogs(
      secret,
      withResource(fixture("claude-code-logs.json"), {
        "nodrail.environment": "nowhere",
      }),
      "json",
    );
    expect(answer.json().partialSuccess.rejectedLogRecords).toBe("3");
    const named = await sendLogs(
      secret,
      withResource(fixture("claude-code-logs.json"), {
        "nodrail.environment": "development",
      }),
      "json",
    );
    expect(named.json()).toEqual({});
    expect(await rows(w.id)).toHaveLength(21);
  });

  test("a personal token's project the workspace doesn't know is no project", async () => {
    const w = await createWorkspace();
    const secret = await reportingToken(w, w.owner);
    const unknown = randomUUID();
    await sendMetrics(
      secret,
      withResource(delta(), { "nodrail.project.id": unknown }),
    );
    await placedAs(w, { project_id: null });
    const spend = await withWorkspace(w.owner, w.id, (context) =>
      spendBreakdown(context, "development", "24h", "project"),
    );
    expect(spend.rows).toEqual([
      expect.objectContaining({ key: "", label: "No project" }),
    ]);
    // Known from enrollment, the same id is kept.
    await admin.query(
      `INSERT INTO nodrail.enrolled_projects (workspace_id, project_id, owner_id)
       VALUES ($1, $2, $3)`,
      [w.id, unknown, w.owner.userId],
    );
    await sendLogs(
      secret,
      withResource(fixture("claude-code-logs.json"), {
        "nodrail.project.id": unknown,
      }),
    );
    const logged = (await rows(w.id)).filter((row) => row.signal === "log");
    expect(logged).toHaveLength(15);
    expect(new Set(logged.map((row) => row.project_id))).toEqual(
      new Set([unknown]),
    );
  });

  test("a slow upload holds no lock while its body is read", async () => {
    const { w, token, agent } = await workspaceWithToken();
    const bytes = new TextEncoder().encode(JSON.stringify(delta()));
    // A body that sends nothing until the test lets it.
    let finish!: () => void;
    let reading!: () => void;
    const started = new Promise<void>((resolve) => (reading = resolve));
    const body = new ReadableStream<Uint8Array>(
      {
        pull: (controller) =>
          new Promise<void>((resolve) => {
            finish = () => {
              controller.enqueue(bytes);
              controller.close();
              resolve();
            };
            reading();
          }),
      },
      { highWaterMark: 0 },
    );
    const init = {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body,
      duplex: "half",
    };
    const answer = metricsRoute.POST(
      new NextRequest(
        "http://localhost/api/v1/otlp/v1/metrics",
        init as ConstructorParameters<typeof NextRequest>[1],
      ),
    );
    await started;
    // Pausing the agent takes its row first: it mustn't wait on the upload.
    await admin.transaction((manager) =>
      manager.query(
        `SELECT 1 FROM nodrail.agents WHERE workspace_id = $1 AND id = $2
         FOR UPDATE NOWAIT`,
        [w.id, agent.id],
      ),
    );
    await admin.transaction((manager) =>
      manager.query(
        `SELECT 1 FROM nodrail.environments WHERE workspace_id = $1 AND id = $2
         FOR UPDATE NOWAIT`,
        [w.id, w.environmentId],
      ),
    );
    finish();
    expect((await answer).status).toBe(200);
    expect(await rows(w.id)).toHaveLength(6);
  });

  test("another workspace sees none of it", async () => {
    const { w, token } = await workspaceWithToken();
    await sendMetrics(token, delta());
    const other = await createWorkspace();
    const seen = await withWorkspace(other.owner, other.id, async (context) => [
      ...(await context.manager.query("SELECT id FROM nodrail.usage_points")),
      ...(await context.manager.query("SELECT id FROM nodrail.run_sessions")),
    ]);
    expect(seen).toEqual([]);
    const own = await withWorkspace(w.owner, w.id, (context) =>
      context.manager.query("SELECT id FROM nodrail.usage_points"),
    );
    expect(own).toHaveLength(6);
  });
});

const accessCheck = (token: string, query: Record<string, string>) =>
  access(
    new NextRequest(
      `https://test.invalid/api/v1/runtime/access?${new URLSearchParams(query)}`,
      { headers: { authorization: `Bearer ${token}` } },
    ),
    { params: Promise.resolve({}) },
  );

async function connectedRun(
  w: TestWorkspace,
  installationId: string,
  key: string,
) {
  const [run]: { id: string; key_ref: string }[] = await admin.query(
    `INSERT INTO nodrail.runs (workspace_id, environment_id, installation_id, key)
     VALUES ($1, $2, $3, $4) RETURNING id, key_ref`,
    [w.id, w.environmentId, installationId, key],
  );
  return run!;
}

describe("sessions join runs", () => {
  test("the access check notes the session, and its usage joins the run", async () => {
    const { w, token, agent } = await workspaceWithToken();
    const key = "github.com/acme/app/feat-usage";
    const run = await connectedRun(w, agent.installationId, key);
    expect(run.key_ref).toBe(runRefOf(key));
    // Usage first, the join after.
    await sendMetrics(token, delta());
    expect((await rows(w.id)).every((row) => row.run_ref === null)).toBe(true);
    const response = await accessCheck(token, { run: key, session: SESSION });
    expect(response.status).toBe(200);
    const [noted] = await admin.query(
      "SELECT * FROM nodrail.run_sessions WHERE workspace_id = $1",
      [w.id],
    );
    expect(noted).toMatchObject({
      run_ref: run.key_ref,
      run_id: run.id,
      session_ref: SESSION,
      installation_id: agent.installationId,
    });
    expect(JSON.stringify(noted)).not.toContain(key);
    expect((await rows(w.id)).every((row) => row.run_ref === run.key_ref)).toBe(
      true,
    );
    // Later usage joins at once; the same note again adds no row.
    await sendLogs(token, fixture("claude-code-logs.json"));
    await accessCheck(token, { run: key, session: SESSION });
    expect(
      await admin.query(
        "SELECT id FROM nodrail.run_sessions WHERE workspace_id = $1",
        [w.id],
      ),
    ).toHaveLength(1);
    expect((await rows(w.id)).every((row) => row.run_ref === run.key_ref)).toBe(
      true,
    );

    // The session sent events too: only those count, never both.
    const summary = await withWorkspace(w.owner, w.id, (context) =>
      getRunSummary(context, "development", run.id),
    );
    expect(summary.usage).toMatchObject({
      source: "telemetry",
      costUsd: "0.0504",
      tokens: {
        input: 1600,
        output: 970,
        cacheRead: 35000,
        cacheCreation: 2000,
      },
      byScope: {
        main: {
          input: 1200,
          output: 800,
          cacheRead: 30000,
          cacheCreation: 2000,
        },
        subagent: {
          input: 300,
          output: 150,
          cacheRead: 5000,
          cacheCreation: 0,
        },
        auxiliary: { input: 100, output: 20, cacheRead: 0, cacheCreation: 0 },
      },
    });
    expect(
      summary.usage!.byModel.map((each) => [each.model, each.costUsd]),
    ).toEqual([
      ["claude-haiku-4-5", "0.0004"],
      ["claude-opus-4-5", "0.0425"],
      ["claude-sonnet-4-5", "0.0075"],
    ]);
    const listed = await withWorkspace(w.owner, w.id, (context) =>
      listRuns(context, "development"),
    );
    expect(listed.runs[0]!.usage).toEqual(summary.usage);

    const read = await runUsageRoute(
      new NextRequest(`https://test.invalid/api/v1/runs/${run.id}/usage`, {
        headers: { authorization: `Bearer ${await readToken(w)}` },
      }),
      { params: Promise.resolve({ id: run.id }) },
    );
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(toWire(summary.usage));
  });

  test("two installations on the same branch: each run counts only its own sessions", async () => {
    const w = await createWorkspace();
    const first = await createAgent(w, "bot");
    const second = await createAgent(w, "other");
    const [firstToken, secondToken] = [
      await issueToken(w, first),
      await issueToken(w, second),
    ];
    const key = "github.com/acme/app/main";
    const mine = await connectedRun(w, first.installationId, key);
    const theirs = await connectedRun(w, second.installationId, key);
    expect(mine.key_ref).toBe(theirs.key_ref);
    await sendMetrics(firstToken, delta());
    await accessCheck(firstToken, { run: key, session: SESSION });
    await accessCheck(secondToken, {
      run: key,
      session: sessionRef("another-machine-session"),
    });
    const summary = (id: string) =>
      withWorkspace(w.owner, w.id, (context) =>
        getRunSummary(context, "development", id),
      );
    expect((await summary(mine.id)).usage).toMatchObject({
      costUsd: "0.05",
      tokens: { input: 1200, output: 800, cacheRead: 30000 },
    });
    expect((await summary(theirs.id)).usage).toBeNull();
    const listed = await withWorkspace(w.owner, w.id, (context) =>
      listRuns(context, "development"),
    );
    expect(
      Object.fromEntries(
        listed.runs.map((run) => [run.id, run.usage?.costUsd ?? null]),
      ),
    ).toEqual({ [mine.id]: "0.05", [theirs.id]: null });
    const reader = await readToken(w);
    const read = await runUsageRoute(
      new NextRequest(`https://test.invalid/api/v1/runs/${theirs.id}/usage`, {
        headers: { authorization: `Bearer ${reader}` },
      }),
      { params: Promise.resolve({ id: theirs.id }) },
    );
    expect(await read.json()).toMatchObject({ cost_usd: null });
  });

  test("a run with no telemetry has none; an unknown run is not found", async () => {
    const { w, agent } = await workspaceWithToken();
    const run = await connectedRun(w, agent.installationId, "quiet");
    const summary = await withWorkspace(w.owner, w.id, (context) =>
      getRunSummary(context, "development", run.id),
    );
    expect(summary.usage).toBeNull();
    const reader = await readToken(w);
    const read = (id: string) =>
      runUsageRoute(
        new NextRequest(`https://test.invalid/api/v1/runs/${id}/usage`, {
          headers: { authorization: `Bearer ${reader}` },
        }),
        { params: Promise.resolve({ id }) },
      );
    expect(await (await read(run.id)).json()).toMatchObject({
      cost_usd: null,
      tokens: { input: 0, cache_read: 0 },
      measured_through: null,
    });
    expect((await read(randomUUID())).status).toBe(404);
    expect((await read("not-a-uuid")).status).toBe(404);
  });

  test("the access check refuses a malformed run or session", async () => {
    const { token } = await workspaceWithToken();
    expect(
      (await accessCheck(token, { run: "x".repeat(201), session: SESSION }))
        .status,
    ).toBe(422);
    expect(
      (await accessCheck(token, { run: "r", session: "raw-id" })).status,
    ).toBe(422);
  });

  test("a local run's reported session joins its person's usage", async () => {
    const w = await createWorkspace();
    const secret = await reportingToken(w, w.owner);
    const run = "f".repeat(32);
    await sendMetrics(secret, delta());
    const answer = await send(
      secret,
      [
        span("nodrail.run.event", {
          "nodrail.machine": MACHINE,
          "nodrail.host": "claude-code",
          "nodrail.run": run,
          "nodrail.run.event": "step.started",
          "nodrail.agent": "dev",
          "nodrail.step": "s1",
          "nodrail.session": SESSION,
        }),
      ],
      { projectId: PROJECT },
    );
    expect(answer.status).toBe(200);
    expect((await rows(w.id)).every((row) => row.run_ref === run)).toBe(true);
    const [local] = await withWorkspace(w.owner, w.id, (context) =>
      listLocalRuns(context, "development"),
    );
    expect(local!.usage).toMatchObject({
      costUsd: "0.05",
      tokens: { input: 1200, output: 800 },
    });
    // The reported session's hash isn't kept with the event itself.
    const [event] = await admin.query(
      "SELECT details FROM nodrail.reported_events WHERE workspace_id = $1",
      [w.id],
    );
    expect(JSON.stringify(event)).not.toContain(SESSION);
  });
});

const readToken = async (w: TestWorkspace) => {
  const { createApiToken } = await import("@/server/modules/api-tokens");
  const { secret } = await withWorkspace(w.owner, w.id, (context) =>
    createApiToken(context, {
      name: "read",
      scopes: ["read"],
      expiresInDays: 30,
    }),
  );
  return secret;
};

describe("spend", () => {
  test("by model, person, project and agent; the most expensive first", async () => {
    const { w, token, agent } = await workspaceWithToken();
    await admin.query(
      `UPDATE nodrail.installations SET enrollment_owner_id = $2,
         enrollment_project_id = $3 WHERE id = $1`,
      [agent.installationId, w.owner.userId, PROJECT],
    );
    await sendMetrics(token, delta());
    await sendLogs(token, fixture("codex-logs.json"));
    const spend = (by: "model" | "person" | "project" | "agent") =>
      withWorkspace(w.owner, w.id, (context) =>
        spendBreakdown(context, "development", "24h", by),
      );
    expect((await spend("model")).rows).toEqual([
      expect.objectContaining({ key: "claude-opus-4-5", costUsd: "0.0425" }),
      expect.objectContaining({ key: "claude-sonnet-4-5", costUsd: "0.0075" }),
      expect.objectContaining({
        key: "gpt-5.1-codex",
        costUsd: null,
        unpricedTokens: 10200,
        tokens: {
          input: 3000,
          output: 1200,
          cacheRead: 6000,
          cacheCreation: 0,
        },
      }),
    ]);
    expect((await spend("person")).rows).toEqual([
      expect.objectContaining({ label: "Owner", costUsd: "0.05" }),
    ]);
    expect((await spend("project")).rows).toEqual([
      expect.objectContaining({ key: PROJECT, label: "Project 5c2a1f3e" }),
    ]);
    expect((await spend("agent")).rows).toEqual([
      expect.objectContaining({ label: "bot", costUsd: "0.05" }),
    ]);
    expect(await spendOverHttp(w, "range=7d&by=model")).toMatchObject({
      range: "7d",
      by: "model",
    });
  });

  test("a member who doesn't see the whole workspace sees only their own", async () => {
    const w = await createWorkspace();
    const viewer = await addMember(w, "viewer");
    await sendMetrics(await reportingToken(w, w.owner), delta());
    const theirs = await withWorkspace(viewer, w.id, (context) =>
      spendBreakdown(context, "development", "30d", "model"),
    );
    expect(theirs.rows).toEqual([]);
  });

  test("older than the window is left out", async () => {
    const { w, token } = await workspaceWithToken();
    await sendMetrics(
      token,
      fixture("claude-code-metrics-delta.json", 3 * 86_400_000),
    );
    const spend = await withWorkspace(w.owner, w.id, (context) =>
      spendBreakdown(context, "development", "24h", "model"),
    );
    expect(spend.rows).toEqual([]);
  });

  test("90 days, as Insights' longest window reads it", async () => {
    const { w, token } = await workspaceWithToken();
    await sendMetrics(
      token,
      fixture("claude-code-metrics-delta.json", 60 * 86_400_000),
    );
    const spend = (range: "30d" | "90d") =>
      withWorkspace(w.owner, w.id, (context) =>
        spendBreakdown(context, "development", range, "model"),
      );
    expect((await spend("30d")).rows).toEqual([]);
    expect((await spend("90d")).rows.map((row) => row.costUsd)).toEqual([
      "0.0425",
      "0.0075",
    ]);
    expect(await spendOverHttp(w, "range=90d&by=model")).toMatchObject({
      range: "90d",
    });
  });
});

describe("lifecycle", () => {
  test("retention removes usage and session notes a year old", async () => {
    const { w, token, agent } = await workspaceWithToken();
    await connectedRun(w, agent.installationId, "old");
    await sendMetrics(token, delta());
    await accessCheck(token, { run: "old", session: SESSION });
    await admin.query(
      `UPDATE nodrail.usage_points SET window_start = now() - interval '400 days',
         window_end = now() - interval '400 days',
         grew_at = now() - interval '400 days' WHERE workspace_id = $1`,
      [w.id],
    );
    await admin.query(
      `UPDATE nodrail.run_sessions SET first_seen_at = now() - interval '400 days',
         last_seen_at = now() - interval '400 days' WHERE workspace_id = $1`,
      [w.id],
    );
    // Counted, but another suite's retention running beside this one may
    // take these rows first: what matters is that they are gone.
    const removed = await applyRetention();
    expect(removed).toMatchObject({
      usagePoints: expect.any(Number),
      runSessions: expect.any(Number),
    });
    expect(await rows(w.id)).toEqual([]);
    expect(
      await admin.query(
        "SELECT id FROM nodrail.run_sessions WHERE workspace_id = $1",
        [w.id],
      ),
    ).toEqual([]);
  });

  test("a removed member's usage leaves with them", async () => {
    const w = await createWorkspace();
    const member = await addMember(w, "viewer");
    await sendMetrics(await reportingToken(w, member), delta());
    expect(await rows(w.id)).toHaveLength(6);
    await withWorkspace(w.owner, w.id, (context) =>
      removeMember(context, member.userId),
    );
    expect(await rows(w.id)).toEqual([]);
  });

  test("new credentials may send telemetry", async () => {
    const w = await createWorkspace();
    const agent = await createAgent(w, "fresh");
    const token = await issueToken(w, agent);
    const [row] = await admin.query(
      "SELECT scopes FROM nodrail.installation_credentials WHERE public_prefix = $1",
      [token.split("_")[1]],
    );
    expect(row.scopes).toContain("telemetry:write");
  });
});
