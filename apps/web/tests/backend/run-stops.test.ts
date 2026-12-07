// Stopping a run (M4): a person stops and resumes it through the management
// API, a loop guard stops it from the host, the access check tells the run's
// hook, and agents' pauses carry a reason. Values never arrive: reports say
// who stopped a local run, never why.
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";
import { GET as access } from "@/app/api/v1/runtime/access/route";
import { POST as guardStop } from "@/app/api/v1/runtime/runs/stop/route";
import { PATCH as changeAccess } from "@/app/api/v1/agents/[key]/access/route";
import { PATCH as resumeRoute } from "@/app/api/v1/runs/[id]/resume/route";
import { PATCH as stopRoute } from "@/app/api/v1/runs/[id]/stop/route";
import { GET as readRun } from "@/app/api/v1/runs/[id]/route";
import { withWorkspace } from "@/server/db/context";
import { pauseAgent, resumeAgent } from "@/server/modules/agents";
import { createApiToken } from "@/server/modules/api-tokens";
import {
  listLocalRuns,
  LOCAL_STOP_REASON,
} from "@/server/modules/reporting/list";
import { getRun, listRuns } from "@/server/modules/runs";
import { resumeRun, stopRun } from "@/server/modules/stops";
import { runMigrations } from "../../scripts/local-stack.mjs";
import {
  backendTestDatabase,
  revertMigrationsThrough,
  withScratchDatabase,
} from "../support/local-stack";
import {
  MACHINE,
  postJson,
  reportingToken,
  send,
  span,
} from "./reporting-world";
import { dispatch, ENV, permit, publish, work } from "./runs-world";
import {
  addMember,
  admin,
  createAgent,
  createWorkspace,
  issueToken,
  useDatabase,
  type TestWorkspace,
} from "./world";

useDatabase();

const origin = "https://control.example.test";

const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

const managed = (
  path: string,
  headers: Record<string, string>,
  body?: unknown,
) =>
  new NextRequest(`${origin}/api/v1/${path}`, {
    method: body === undefined ? "GET" : "PATCH",
    headers: {
      ...headers,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const id = (value: string) => ({ params: Promise.resolve({ id: value }) });

async function tokens(w: TestWorkspace) {
  const issue = (scopes: string[]) =>
    withWorkspace(w.owner, w.id, (context) =>
      createApiToken(context, { name: "Ops", scopes, expiresInDays: 30 }),
    );
  return {
    writer: bearer((await issue(["agents:manage"])).secret),
    reader: bearer((await issue([])).secret),
  };
}

/** A workspace with an agent's credential, and a run key not used yet. */
async function connected() {
  const w = await createWorkspace();
  const bot = await createAgent(w, "bot");
  const token = await issueToken(w, bot);
  return { w, bot, token, key: `feat/${randomUUID().slice(0, 8)}` };
}

/** The run with this key, as the console lists it. */
async function runByKey(w: TestWorkspace, key: string) {
  const { runs } = await withWorkspace(w.owner, w.id, (context) =>
    listRuns(context, ENV),
  );
  return runs.find((item) => item.key === key)!;
}

/** A workspace whose agent has a connected run with one finished step. */
async function stoppable() {
  const agent = await connected();
  await work(agent.token, agent.key, "dev", "done");
  const run = await runByKey(agent.w, agent.key);
  return { ...agent, run, ...(await tokens(agent.w)) };
}

const askAccess = async (token: string, run?: string) => {
  const query = new URLSearchParams(run ? { run } : {});
  const response = await access(
    new NextRequest(`https://test.invalid/api/v1/runtime/access?${query}`, {
      headers: bearer(token),
    }),
    { params: Promise.resolve({}) },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
};

const audits = (workspaceId: string, code: string) =>
  admin.query(
    `SELECT event_type, actor_kind, payload_safe FROM nodrail.audit_events
     WHERE workspace_id = $1 AND decision_code = $2 ORDER BY occurred_at`,
    [workspaceId, code],
  ) as Promise<
    {
      event_type: string;
      actor_kind: string;
      payload_safe: Record<string, unknown>;
    }[]
  >;

describe("a person stopping a connected run", () => {
  test("stops it with a reason, once, and the run's hook is told; resume clears it", async () => {
    const { w, token, key, run, writer, reader } = await stoppable();
    expect(run.stop).toBeNull();
    expect(await askAccess(token, key)).toMatchObject({ run_stopped: null });
    // Without a run, the answer says nothing about one.
    expect(await askAccess(token)).not.toHaveProperty("run_stopped");

    const path = `runs/${run.id}/stop`;
    expect(
      (await stopRoute(managed(path, reader, { reason: "x" }), id(run.id)))
        .status,
    ).toBe(403);
    expect(
      (await stopRoute(managed(path, writer, { reason: " \n " }), id(run.id)))
        .status,
    ).toBe(422);
    expect(
      (
        await stopRoute(
          managed(path, writer, { reason: "x".repeat(501) }),
          id(run.id),
        )
      ).status,
    ).toBe(422);

    const stopped = await stopRoute(
      managed(path, writer, { reason: "  It keeps\nre-running the tests " }),
      id(run.id),
    );
    expect(stopped.status).toBe(200);
    const stop = {
      at: expect.any(String),
      by: { kind: "person", name: w.owner.name },
      reason: "It keeps re-running the tests",
    };
    expect(await stopped.json()).toEqual(stop);
    // Again: the first reason, and who gave it, stand.
    expect(
      await (
        await stopRoute(managed(path, writer, { reason: "Other" }), id(run.id))
      ).json(),
    ).toEqual(stop);

    expect(await askAccess(token, key)).toMatchObject({
      run_stopped: {
        at: expect.any(String),
        by: "person",
        reason: "It keeps re-running the tests",
      },
    });
    const read = await readRun(managed(`runs/${run.id}`, reader), id(run.id));
    expect(((await read.json()) as { stop: unknown }).stop).toEqual(stop);

    const resumed = await resumeRoute(
      managed(`runs/${run.id}/resume`, writer, {}),
      id(run.id),
    );
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toMatchObject({ id: run.id, stop: null });
    expect(await askAccess(token, key)).toMatchObject({ run_stopped: null });

    expect(await audits(w.id, "run_stopped")).toEqual([
      {
        event_type: "run.stopped",
        actor_kind: "human",
        payload_safe: { run: run.id, reason: "It keeps re-running the tests" },
      },
    ]);
    expect(await audits(w.id, "run_resumed")).toEqual([
      {
        event_type: "run.resumed",
        actor_kind: "human",
        payload_safe: { run: run.id, reason: "It keeps re-running the tests" },
      },
    ]);
  });

  test("another workspace, a viewer and an unknown run can't stop it", async () => {
    const { w, run } = await stoppable();
    const outsider = await createWorkspace();
    const { writer } = await tokens(outsider);
    expect(
      (
        await stopRoute(
          managed(`runs/${run.id}/stop`, writer, { reason: "x" }),
          id(run.id),
        )
      ).status,
    ).toBe(404);
    const viewer = await addMember(w, "viewer");
    await expect(
      withWorkspace(viewer, w.id, (context) =>
        stopRun(context, ENV, run.id, { reason: "x" }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      withWorkspace(w.owner, w.id, (context) =>
        stopRun(context, ENV, "not-a-run", { reason: "x" }),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      withWorkspace(w.owner, w.id, (context) =>
        stopRun(context, "production", run.id, { reason: "x" }),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Resuming a run that isn't stopped changes nothing and records nothing.
    const summary = await withWorkspace(w.owner, w.id, (context) =>
      resumeRun(context, ENV, run.id, {}),
    );
    expect(summary.stop).toBeNull();
    expect(await audits(w.id, "run_resumed")).toEqual([]);
  });

  test("another installation with the same run key is another run", async () => {
    const { w, key, run } = await stoppable();
    const other = await createAgent(w, "other");
    const otherToken = await issueToken(w, other);
    await withWorkspace(w.owner, w.id, (context) =>
      stopRun(context, ENV, run.id, { reason: "Only this one" }),
    );
    expect(await askAccess(otherToken, key)).toMatchObject({
      run_stopped: null,
    });
  });
});

describe("a stopped run's calls that Cloud decides", () => {
  const asOwner = <T>(
    w: TestWorkspace,
    work_: (context: Parameters<typeof stopRun>[0]) => Promise<T>,
  ) => withWorkspace(w.owner, w.id, work_);

  test("a submit in a stopped run is denied before the rules, and allowed again once resumed", async () => {
    const { w, token, key, run } = await stoppable();
    await publish(w);
    // Submitted before the stop: READY, then refused at its permit.
    const earlier = await dispatch(token, "helper", { key });
    expect(earlier.code).toBe("READY");
    await asOwner(w, (context) =>
      stopRun(context, ENV, run.id, { reason: "wrong branch" }),
    );

    const denied = await dispatch(token, "helper", { key });
    expect(denied).toMatchObject({ code: "DENIED", reason: "run_stopped" });
    expect(await permit(token, earlier)).toMatchObject({
      code: "DENIED",
      reason: "run_stopped",
    });
    // Recorded as a pause denial is: its own decision, saying who stopped
    // the run and never why, in the run but outside its history.
    const recorded = await audits(w.id, "denied_run_stopped");
    expect(recorded).toHaveLength(2);
    expect(recorded.map((row) => row.payload_safe)).toEqual([
      // Refused before it was recorded: no gate counts it.
      { detail: "Denied: run stopped by a person", recorded: false },
      { detail: "Denied: run stopped by a person", recorded: false },
    ]);
    expect(JSON.stringify(recorded)).not.toContain("wrong branch");
    const [placed] = (await admin.query(
      `SELECT run_id, access_epoch FROM nodrail.action_requests
       WHERE workspace_id = $1 AND id = $2`,
      [w.id, denied.action_id],
    )) as { run_id: string; access_epoch: number }[];
    expect(placed).toEqual({ run_id: run.id, access_epoch: 0 });
    // The run's timeline says why the call was denied, as Activity does.
    const timeline = await asOwner(w, (context) =>
      getRun(context, ENV, run.id),
    );
    expect(
      timeline.timeline.flatMap((entry) =>
        entry.kind === "action" && entry.action.id === denied.action_id
          ? [entry.action.pauseDenial]
          : [],
      ),
    ).toEqual(["Denied: run stopped by a person"]);
    // A call outside the run isn't the run's to stop.
    expect((await dispatch(token, "helper")).code).toBe("READY");

    await asOwner(w, (context) => resumeRun(context, ENV, run.id, {}));
    expect((await dispatch(token, "helper", { key })).code).toBe("READY");
    // The action denied at its permit while stopped is permitted now.
    expect(await permit(token, earlier)).toMatchObject({ code: "ALLOW" });
  });

  test("a guard's stop holds for Cloud's decisions too", async () => {
    const { w, token, key } = await connected();
    await publish(w);
    await postJson(guardStop as never, "runtime/runs/stop", token, {
      run: key,
      guard: "no-repeats",
      reason:
        "guard no-repeats: shell ran with the same input 5 times in a row (limit 5)",
    });
    expect(await dispatch(token, "helper", { key })).toMatchObject({
      code: "DENIED",
      reason: "run_stopped",
    });
    const [denial] = await audits(w.id, "denied_run_stopped");
    expect(denial?.payload_safe).toEqual({
      detail: "Denied: run stopped by guard no-repeats",
      recorded: false,
    });
  });
});

describe("a loop guard stopping a run on the host", () => {
  const tell = (token: string, body: unknown) =>
    postJson(guardStop as never, "runtime/runs/stop", token, body);

  test("stops the run, created if new, by the guard; a person resumes it", async () => {
    const { w, token, key } = await connected();
    const reason =
      "guard no-repeats: shell ran with the same input 5 times in a row (limit 5). Change the approach or the input, then retry.";
    expect(
      await tell(token, { run: key, guard: "no-repeats", reason }),
    ).toEqual({ status: 200, json: { stopped: true, changed: true } });
    expect(
      await tell(token, { run: key, guard: "no-repeats", reason: "again" }),
    ).toEqual({ status: 200, json: { stopped: true, changed: false } });
    expect(await askAccess(token, key)).toMatchObject({
      run_stopped: { by: "guard", guard: "no-repeats", reason },
    });
    const run = await runByKey(w, key);
    expect(run.stop).toEqual({
      at: expect.any(String),
      by: { kind: "guard", guard: "no-repeats" },
      reason,
    });
    const [audit] = await audits(w.id, "run_stopped");
    expect(audit).toMatchObject({
      actor_kind: "system",
      payload_safe: { run: run.id, guard: "no-repeats", reason },
    });
    await withWorkspace(w.owner, w.id, (context) =>
      resumeRun(context, ENV, run.id, {}),
    );
    expect(await askAccess(token, key)).toMatchObject({ run_stopped: null });
    const detail = await withWorkspace(w.owner, w.id, (context) =>
      getRun(context, ENV, run.id),
    );
    expect(detail.stop).toBeNull();
  });

  test.each([
    [{ run: "k", guard: "Not A Key", reason: "x" }],
    [{ run: "k", guard: "g", reason: "" }],
    [{ run: "k", guard: "g", reason: "x".repeat(501) }],
    [{ run: "", guard: "g", reason: "x" }],
    [{ run: "k", guard: "g", reason: "x", input: { command: "ls" } }],
  ])("refuses %j", async (body) => {
    const { token } = await connected();
    expect((await tell(token, body)).status).toBe(422);
  });
});

describe("the stop columns", () => {
  test("a stop has a reason, and one author: a person or a guard", async () => {
    const { w, run } = await stoppable();
    const set = (columns: string) =>
      admin.query(
        `UPDATE nodrail.runs SET ${columns} WHERE workspace_id = $1 AND id = $2`,
        [w.id, run.id],
      );
    await expect(set("stopped_at = now()")).rejects.toThrow(/runs_stop/);
    await expect(
      set(
        `stopped_at = now(), stop_reason = 'x', stopped_by = '${w.owner.userId}', stopped_by_guard = 'g'`,
      ),
    ).rejects.toThrow(/runs_stop/);
    await expect(
      set("stopped_at = now(), stop_reason = '', stopped_by_guard = 'g'"),
    ).rejects.toThrow(/runs_stop_reason/);
    await expect(
      set("stopped_at = now(), stop_reason = 'x', stopped_by_guard = 'Bad Id'"),
    ).rejects.toThrow(/runs_stopped_by_guard/);
    await expect(
      set(
        `stopped_at = now(), stop_reason = 'x', stopped_by = '${randomUUID()}'`,
      ),
    ).rejects.toThrow(/foreign key/);
  });
});

describe("an agent's pause reason", () => {
  test("is shown in the hook's denial, audited, and cleared on resume", async () => {
    const { w, token } = await connected();
    const { writer } = await tokens(w);
    const key = { params: Promise.resolve({ key: "bot" }) };
    const patch = (body: unknown) =>
      changeAccess(managed("agents/bot/access", writer, body), key);
    expect((await patch({ status: "active", reason: "x" })).status).toBe(422);
    expect(
      (await patch({ status: "paused", reason: "x".repeat(501) })).status,
    ).toBe(422);
    expect(
      await (await patch({ status: "paused", reason: "Rotating keys" })).json(),
    ).toEqual({ status: "paused" });
    expect(await askAccess(token)).toMatchObject({
      paused: true,
      reason: "Access for bot is paused: Rotating keys",
    });
    const [paused] = await audits(w.id, "agent_paused");
    expect(paused?.payload_safe).toEqual({
      detail: "Rotating keys",
      reason: "Rotating keys",
    });
    await withWorkspace(w.owner, w.id, (context) =>
      resumeAgent(context, "bot"),
    );
    const [row] = await admin.query(
      "SELECT pause_reason FROM nodrail.agents WHERE workspace_id = $1 AND external_key = 'bot'",
      [w.id],
    );
    expect(row.pause_reason).toBeNull();
    // Paused with no reason, the denial says whose access, with no reason.
    await withWorkspace(w.owner, w.id, (context) => pauseAgent(context, "bot"));
    expect(await askAccess(token)).toMatchObject({
      reason: "Access for bot is paused.",
    });
    // The database holds a reason only for a paused agent.
    await expect(
      admin.query(
        "UPDATE nodrail.agents SET access_status = 'active', paused_at = NULL, pause_reason = 'x' WHERE workspace_id = $1 AND external_key = 'bot'",
        [w.id],
      ),
    ).rejects.toThrow(/agents_pause_reason/);
  });
});

describe("a local run's stop, as reported", () => {
  const RUN = "f".repeat(32);
  const event = (type: string, extra: Record<string, string>, at: number) =>
    span(
      "nodrail.run.event",
      {
        "nodrail.machine": MACHINE,
        "nodrail.host": "claude-code",
        "nodrail.run": RUN,
        "nodrail.run.event": type,
        "nodrail.agent": "main",
        ...extra,
      },
      at,
    );

  test("says who stopped it and keeps digests and states, never a reason", async () => {
    const w = await createWorkspace();
    const secret = await reportingToken(w, w.owner);
    const t = Date.now() - 10_000;
    const digest = `sha256:${"a".repeat(64)}`;
    const sent = await send(secret, [
      event(
        "action",
        {
          "nodrail.tool": "shell",
          "nodrail.operation": "command.run",
          "nodrail.outcome": "deny",
          "nodrail.change": "false",
          "nodrail.input_sha256": digest,
        },
        t,
      ),
      event("action.result", { "nodrail.execution": "failed" }, t + 1000),
      event(
        "run.stopped",
        { "nodrail.stop.by": "guard", "nodrail.stop.guard": "breaker" },
        t + 2000,
      ),
    ]);
    expect(sent.status).toBe(200);
    const [run] = await withWorkspace(w.owner, w.id, (context) =>
      listLocalRuns(context, ENV),
    );
    expect(run).toMatchObject({
      actions: { allowed: 0, denied: 1, other: 0 },
      steps: [],
      stop: {
        at: new Date(t + 2000).toISOString(),
        by: { kind: "guard", guard: "breaker" },
        reason: LOCAL_STOP_REASON,
      },
    });
    const stored = await admin.query(
      `SELECT run_event, details FROM nodrail.reported_events
       WHERE workspace_id = $1 ORDER BY occurred_at`,
      [w.id],
    );
    expect(stored).toEqual([
      {
        run_event: "action",
        details: { outcome: "deny", change: false, inputSha256: digest },
      },
      { run_event: "action.result", details: { execution: "failed" } },
      {
        run_event: "run.stopped",
        details: { stopBy: "guard", stopGuard: "breaker" },
      },
    ]);

    await send(secret, [
      event("run.resumed", { "nodrail.stop.by": "person" }, t + 3000),
    ]);
    await send(secret, [
      event("run.stopped", { "nodrail.stop.by": "person" }, t + 4000),
    ]);
    const [again] = await withWorkspace(w.owner, w.id, (context) =>
      listLocalRuns(context, ENV),
    );
    expect(again?.stop).toEqual({
      at: new Date(t + 4000).toISOString(),
      by: { kind: "person", name: w.owner.name },
      reason: LOCAL_STOP_REASON,
    });
  });
});

test("the migration goes down and up again, whatever came after it", async () => {
  await withScratchDatabase(
    `${backendTestDatabase().database}_stops`,
    async (urls) => {
      const owner = new DataSource({ type: "postgres", url: urls.owner });
      await owner.initialize();
      const columns = async (table: string) =>
        (
          (await owner.query(
            `SELECT column_name FROM information_schema.columns
             WHERE table_schema = 'nodrail' AND table_name = $1`,
            [table],
          )) as { column_name: string }[]
        ).map(({ column_name }) => column_name);
      try {
        revertMigrationsThrough(urls.owner, "RunStops");
        expect(await columns("runs")).not.toContain("stopped_at");
        expect(await columns("agents")).not.toContain("pause_reason");
        runMigrations(urls.owner);
        expect(await columns("runs")).toEqual(
          expect.arrayContaining([
            "stopped_at",
            "stopped_by",
            "stop_reason",
            "stopped_by_guard",
          ]),
        );
        expect(await columns("agents")).toContain("pause_reason");
        const [grant] = await owner.query(
          `SELECT has_column_privilege('nodrail_app', 'nodrail.runs', 'stop_reason', 'UPDATE') AS runs,
                  has_column_privilege('nodrail_app', 'nodrail.agents', 'pause_reason', 'UPDATE') AS agents`,
        );
        expect(grant).toEqual({ runs: true, agents: true });
      } finally {
        await owner.destroy();
      }
    },
  );
});
