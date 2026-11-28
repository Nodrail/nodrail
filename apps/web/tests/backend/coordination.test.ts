import { createHash, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { DataSource } from "typeorm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GET as accessRoute } from "@/app/api/v1/runtime/access/route";
import { POST as touchesRoute } from "@/app/api/v1/runtime/touches/route";
import { GET as activeRoute } from "@/app/api/v1/runs/active/route";
import {
  GET as environmentRoute,
  PATCH as environmentPatch,
} from "@/app/api/v1/environments/[slug]/route";
import { readWorkspace, withWorkspace } from "@/server/db/context";
import { Coordination9999970000000 } from "@/server/db/migrations/9999970000000-Coordination";
import { pauseAgent } from "@/server/modules/agents";
import { createApiToken } from "@/server/modules/api-tokens";
import {
  environmentSettings,
  listActiveRuns,
  updateEnvironmentSettings,
} from "@/server/modules/coordination";
import { getRunSummary, listRuns } from "@/server/modules/runs";
import {
  flagIdleSessions,
  sweepCoordination,
} from "@/server/maintenance/coordination";
import { asMaintenance } from "@/server/db/context";
import {
  backendTestDatabase,
  withScratchDatabase,
} from "../support/local-stack";
import { postJson } from "./reporting-world";
import { ENV, dispatch, publish } from "./runs-world";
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

const getPrincipal = vi.hoisted(() => vi.fn());
vi.mock("@/server/auth/current", () => ({ getPrincipal }));

const origin = "https://control.example.test";
beforeEach(() => vi.stubEnv("APP_ORIGIN", origin));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

const POLICY = (max = 1) => `- required_engine_version: 6
- rule: Anything
  tool: files
  operation: file.write
  resource: { kind: file, match: any }
  effect: allow
- run_limit: Runs at a time
  id: runs
  max_active_runs: ${max}
  across: environment
- path_lock: Migrations
  id: migrations
  exclusive_paths: ["db/migrations/**"]
`;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const ref = (text: string) => sha(text).slice(0, 32);
const session = () => ref(randomUUID());

type Access = {
  status: number;
  json: {
    run_limit?: { id: string; max: number; active: number; across: string };
    paused: boolean;
  };
};

async function access(
  token: string,
  place: { run: string; session: string; event?: string },
  extra: Record<string, string> = {},
): Promise<Access> {
  const query = new URLSearchParams({
    call: `codex:${randomUUID()}`,
    ...place,
    ...extra,
  });
  const response = await accessRoute(
    new NextRequest(`${origin}/api/v1/runtime/access?${query}`, {
      headers: { authorization: `Bearer ${token}` },
    }),
    { params: Promise.resolve({}) },
  );
  return { status: response.status, json: await response.json() };
}

const touches = (token: string, body: object) =>
  postJson(touchesRoute, "runtime/touches", token, body);

async function coordinated(max = 1) {
  const w = await createWorkspace();
  const bot = await createAgent(w, "bot");
  const other = await createAgent(w, "other");
  await publish(w, POLICY(max));
  return {
    w,
    token: await issueToken(w, bot),
    second: await issueToken(w, other),
  };
}

const active = (w: TestWorkspace, query: object = {}) =>
  withWorkspace(w.owner, w.id, (context) =>
    listActiveRuns(context, ENV, query),
  );

describe("the active-session registry", () => {
  test("heartbeats keep a session active, a tool call is its last call, SessionEnd ends it", async () => {
    const { w, token } = await coordinated(5);
    const one = { run: "acme/app/feat-a", session: session() };
    expect(
      (await access(token, { ...one, event: "SessionStart" })).json,
    ).toMatchObject({ paused: false, run_limit: null });
    let runs = (await active(w)).runs;
    expect(runs).toEqual([
      expect.objectContaining({
        run: ref(one.run),
        runId: null,
        overlaps: 0,
        activity: expect.objectContaining({
          sessions: 1,
          lastCallAt: null,
          idle: false,
        }),
      }),
    ]);
    await access(token, { ...one, event: "PreToolUse" });
    runs = (await active(w)).runs;
    expect(runs[0]!.activity.lastCallAt).not.toBeNull();
    const [row] = await admin.query(
      `SELECT host, user_id, project_id, session_ref, run_ref, lease_expires_at - last_seen_at AS lease
       FROM nodrail.active_sessions WHERE workspace_id = $1`,
      [w.id],
    );
    // Only digests: the run key and the session id are never stored.
    expect(row).toMatchObject({
      host: "codex",
      session_ref: one.session,
      run_ref: ref(one.run),
    });
    expect(JSON.stringify(row)).not.toContain("feat-a");

    await access(token, { ...one, event: "SessionEnd" });
    expect((await active(w)).runs).toEqual([]);
  });

  test("a check without a run or a session records nothing and answers as before", async () => {
    const { w, token } = await coordinated();
    const response = await access(token, { run: "x", session: "" }, {});
    expect(response.status).toBe(422);
    const plain = await accessRoute(
      new NextRequest(`${origin}/api/v1/runtime/access`, {
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({}) },
    );
    expect(await plain.json()).not.toHaveProperty("run_limit");
    expect((await active(w)).runs).toEqual([]);
  });

  test("a connected run is named by its key, and run summaries carry its activity", async () => {
    const { w, token } = await coordinated(5);
    await dispatch(token, "qa", { key: "feat/live" });
    const live = { run: "feat/live", session: session() };
    await access(token, { ...live, event: "PreToolUse" });
    const [listed] = (await active(w)).runs;
    expect(listed).toMatchObject({
      run: "feat/live",
      runId: expect.any(String),
    });
    const summary = await withWorkspace(w.owner, w.id, (context) =>
      getRunSummary(context, ENV, listed!.runId!),
    );
    expect(summary.active).toMatchObject({ sessions: 1, idle: false });
    const { runs } = await withWorkspace(w.owner, w.id, (context) =>
      listRuns(context, ENV),
    );
    expect(runs[0]!.active?.sessions).toBe(1);
    await access(token, { ...live, event: "SessionEnd" });
    const ended = await withWorkspace(w.owner, w.id, (context) =>
      getRunSummary(context, ENV, listed!.runId!),
    );
    expect(ended.active).toBeNull();
  });

  test("a session with no tool call past the environment's threshold is idle, and the sweep flags it", async () => {
    const { w, token } = await coordinated(5);
    const one = { run: "feat/idle", session: session() };
    await access(token, { ...one, event: "PreToolUse" });
    await admin.query(
      `UPDATE nodrail.active_sessions SET started_at = started_at - interval '1 hour',
         last_call_at = clock_timestamp() - interval '21 minutes'
       WHERE workspace_id = $1`,
      [w.id],
    );
    expect((await active(w)).runs[0]!.activity.idle).toBe(true);
    await withWorkspace(w.owner, w.id, (context) =>
      updateEnvironmentSettings(context, ENV, { idleAfterSeconds: 3600 }),
    );
    expect((await active(w)).runs[0]!.activity.idle).toBe(false);
    await withWorkspace(w.owner, w.id, (context) =>
      updateEnvironmentSettings(context, ENV, { idleAfterSeconds: 60 }),
    );
    // Still spending tokens: not flagged. Then nothing spent: flagged.
    const spending = vi.fn(() => 10);
    expect(
      await asMaintenance((manager) => flagIdleSessions(manager, spending)),
    ).toBe(0);
    expect(spending).toHaveBeenCalledWith(one.session, expect.any(Date), w.id);
    await asMaintenance((manager) => flagIdleSessions(manager));
    const [flagged] = await admin.query(
      "SELECT idle_flagged_at FROM nodrail.active_sessions WHERE workspace_id = $1",
      [w.id],
    );
    expect(flagged.idle_flagged_at).not.toBeNull();
    // A tool call clears the flag.
    await access(token, { ...one, event: "PreToolUse" });
    const [cleared] = await admin.query(
      "SELECT idle_flagged_at FROM nodrail.active_sessions WHERE workspace_id = $1",
      [w.id],
    );
    expect(cleared.idle_flagged_at).toBeNull();
  });
});

describe("max_active_runs", () => {
  test("a full run limit refuses a new run with a reason, and a finished run frees its slot", async () => {
    const { token, second } = await coordinated(1);
    const a = { run: "feat/a", session: session() };
    const b = { run: "feat/b", session: session() };
    expect(
      (await access(token, { ...a, event: "SessionStart" })).json,
    ).toMatchObject({
      run_limit: null,
    });
    // A second session of the same run shares its slot.
    expect(
      (
        await access(second, {
          run: a.run,
          session: session(),
          event: "PreToolUse",
        })
      ).json.run_limit,
    ).toBeNull();
    expect(
      (await access(second, { ...b, event: "PreToolUse" })).json.run_limit,
    ).toEqual({ id: "runs", max: 1, active: 1, across: "environment" });
    // Refused, it holds no slot: the count stays one.
    expect(
      (await access(token, { ...b, event: "PreToolUse" })).json.run_limit,
    ).toMatchObject({ active: 1 });
    await access(token, { ...a, event: "SessionEnd" });
    // The other session of run a still works in it.
    expect(
      (await access(token, { ...b, event: "PreToolUse" })).json.run_limit,
    ).toMatchObject({ active: 1 });
    await admin.query(
      `UPDATE nodrail.active_sessions SET ended_at = clock_timestamp()
       WHERE run_ref = $1`,
      [ref(a.run)],
    );
    await access(second, {
      run: a.run,
      session: session(),
      event: "SessionEnd",
    });
    expect(
      (await access(token, { ...b, event: "PreToolUse" })).json.run_limit,
    ).toBeNull();
  });

  test("a slot whose lease ran out is released, and the run is admitted again later", async () => {
    const { w, token } = await coordinated(1);
    const a = { run: "feat/a", session: session() };
    const b = { run: "feat/b", session: session() };
    await access(token, { ...a, event: "PreToolUse" });
    await admin.query(
      `UPDATE nodrail.budget_reservations SET expires_at = clock_timestamp() - interval '1 second'
       WHERE workspace_id = $1`,
      [w.id],
    );
    expect(
      (await access(token, { ...b, event: "PreToolUse" })).json.run_limit,
    ).toBeNull();
    const [released] = await admin.query(
      `SELECT r.state, r.settled_by, l.call_key FROM nodrail.budget_reservations r
       JOIN nodrail.budget_leases l ON l.id = r.lease_id
       WHERE r.workspace_id = $1 AND l.call_key = $2`,
      [w.id, `run:${ref(a.run)}`],
    );
    expect(released).toMatchObject({
      state: "released",
      settled_by: "runtime",
    });
    // Back after b ends: a takes a fresh lease, as a lease holds one slot.
    await access(token, { ...b, event: "SessionEnd" });
    expect(
      (await access(token, { ...a, event: "PreToolUse" })).json.run_limit,
    ).toBeNull();
    const leases = await admin.query(
      `SELECT call_key FROM nodrail.budget_leases WHERE workspace_id = $1 ORDER BY call_key`,
      [w.id],
    );
    expect(
      leases.map((row: { call_key: string }) => row.call_key).sort(),
    ).toEqual(
      [`run:${ref(a.run)}`, `run:${ref(a.run)}:1`, `run:${ref(b.run)}`].sort(),
    );
  });

  test("a paused agent takes no slot", async () => {
    const { w, token } = await coordinated(1);
    await withWorkspace(w.owner, w.id, (context) => pauseAgent(context, "bot"));
    const answer = await access(token, {
      run: "feat/paused",
      session: session(),
      event: "PreToolUse",
    });
    expect(answer.json).toMatchObject({ paused: true, run_limit: null });
    expect(
      await admin.query(
        "SELECT 1 FROM nodrail.budget_reservations WHERE workspace_id = $1",
        [w.id],
      ),
    ).toEqual([]);
  });

  test("without run limits nothing is reserved", async () => {
    const w = await createWorkspace();
    const bot = await createAgent(w, "bot");
    await publish(w);
    const token = await issueToken(w, bot);
    expect(
      (
        await access(token, {
          run: "feat/x",
          session: session(),
          event: "PreToolUse",
        })
      ).json.run_limit,
    ).toBeNull();
    expect(
      await admin.query(
        "SELECT 1 FROM nodrail.budget_windows WHERE workspace_id = $1",
        [w.id],
      ),
    ).toEqual([]);
  });
});

describe("overlaps and path locks", () => {
  test("runs that touch the same paths conflict, and merge in order of fewest overlaps", async () => {
    const { w, token, second } = await coordinated(5);
    const runs = ["feat/a", "feat/b", "feat/c"].map((run) => ({
      run,
      session: session(),
    }));
    for (const run of runs)
      await access(token, { ...run, event: "PreToolUse" });
    const [p1, p2, p3] = ["src/a.ts", "src/b.ts", "src/c.ts"].map(sha);
    expect(
      (await touches(token, { ...runs[0], paths: [p1, p2], locks: [] })).json,
    ).toEqual({ locks: [] });
    await touches(second, { ...runs[1], paths: [p1, p2, p1], locks: [] });
    await touches(token, { ...runs[2], paths: [p2, p3], locks: [] });
    await touches(token, { ...runs[0], paths: [p1], locks: [] });
    const found = await active(w);
    const name = (key: string) => ref(key);
    expect(found.conflicts).toEqual(
      expect.arrayContaining([
        {
          runs: expect.arrayContaining([name("feat/a"), name("feat/b")]),
          paths: 2,
        },
        {
          runs: expect.arrayContaining([name("feat/a"), name("feat/c")]),
          paths: 1,
        },
        {
          runs: expect.arrayContaining([name("feat/b"), name("feat/c")]),
          paths: 1,
        },
      ]),
    );
    expect(found.runs.every((run) => run.overlaps === 2)).toBe(true);
    // All overlap twice: the oldest first.
    await admin.query(
      `UPDATE nodrail.active_sessions SET started_at = started_at - interval '1 hour'
       WHERE run_ref = $1`,
      [name("feat/c")],
    );
    expect((await active(w)).mergeOrder[0]).toBe(name("feat/c"));
    const [counted] = await admin.query(
      `SELECT touches FROM nodrail.run_touches WHERE run_ref = $1 AND path_digest = $2`,
      [name("feat/a"), p1],
    );
    expect(counted.touches).toBe(2);
    // A run that ended is no longer in conflict.
    await access(token, { ...runs[1]!, event: "SessionEnd" });
    const after = await active(w);
    expect(after.runs).toHaveLength(2);
    expect(after.conflicts).toEqual([
      {
        runs: expect.arrayContaining([name("feat/a"), name("feat/c")]),
        paths: 1,
      },
    ]);
  });

  test("a path lock goes to the first active run; another is told who holds it until it is free", async () => {
    const { w, token, second } = await coordinated(5);
    await dispatch(token, "dev", { key: "feat/a" });
    const a = { run: "feat/a", session: session() };
    const b = { run: "feat/b", session: session() };
    const path = [sha("db/migrations/1.ts")];
    await access(token, { ...a, event: "PreToolUse" });
    expect(
      (await touches(token, { ...a, paths: path, locks: ["migrations"] })).json,
    ).toEqual({
      locks: [{ id: "migrations", state: "granted", holder_run: null }],
    });
    expect(
      (await touches(second, { ...b, paths: path, locks: ["migrations"] }))
        .json,
    ).toEqual({
      locks: [{ id: "migrations", state: "held", holder_run: "feat/a" }],
    });
    // The holder asks again: still its own.
    expect(
      (await touches(token, { ...a, paths: path, locks: ["migrations"] })).json
        .locks[0].state,
    ).toBe("granted");
    // Its lock runs out: the other run takes it over.
    await admin.query(
      `UPDATE nodrail.path_locks SET acquired_at = acquired_at - interval '1 hour',
         expires_at = clock_timestamp() - interval '1 second' WHERE workspace_id = $1`,
      [w.id],
    );
    expect(
      (await touches(second, { ...b, paths: path, locks: ["migrations"] })).json
        .locks[0],
    ).toEqual({ id: "migrations", state: "granted", holder_run: null });
    // When the holder's last session ends, its locks are free at once.
    await access(second, { ...b, event: "SessionEnd" });
    expect(
      (await touches(token, { ...a, paths: path, locks: ["migrations"] })).json
        .locks[0].state,
    ).toBe("granted");
  });

  test("a heartbeat keeps the run's locks held", async () => {
    const { w, token } = await coordinated(5);
    const a = { run: "feat/a", session: session() };
    await touches(token, { ...a, paths: [], locks: ["migrations"] });
    await admin.query(
      `UPDATE nodrail.path_locks SET acquired_at = acquired_at - interval '1 hour',
         expires_at = clock_timestamp() + interval '1 minute' WHERE workspace_id = $1`,
      [w.id],
    );
    await access(token, { ...a, event: "PreToolUse" });
    const [lock] = await admin.query(
      `SELECT expires_at > clock_timestamp() + interval '9 minutes' AS renewed
       FROM nodrail.path_locks WHERE workspace_id = $1`,
      [w.id],
    );
    expect(lock.renewed).toBe(true);
  });

  test("touches take digests only and refuse anything else", async () => {
    const { token } = await coordinated();
    const run = { run: "feat/a", session: session() };
    for (const body of [
      { ...run, paths: ["src/a.ts"], locks: [] },
      { ...run, paths: [], locks: ["Bad Id"] },
      {
        ...run,
        paths: Array.from({ length: 51 }, (_, i) => sha(String(i))),
        locks: [],
      },
      { ...run, paths: [], locks: [], extra: true },
    ])
      expect((await touches(token, body)).status).toBe(422);
  });
});

describe("settings, reads and the sweep", () => {
  test("an environment's idle threshold is a workspace setting with bounds", async () => {
    const w = await createWorkspace();
    const member = await addMember(w, "viewer");
    expect(
      await withWorkspace(w.owner, w.id, (context) =>
        environmentSettings(context, ENV),
      ),
    ).toEqual({ environment: ENV, idleAfterSeconds: 1200 });
    await expect(
      withWorkspace(member, w.id, (context) =>
        updateEnvironmentSettings(context, ENV, { idleAfterSeconds: 600 }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    for (const idleAfterSeconds of [59, 86401, 1.5])
      await expect(
        withWorkspace(w.owner, w.id, (context) =>
          updateEnvironmentSettings(context, ENV, { idleAfterSeconds }),
        ),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const issue = (scopes: string[]) =>
      withWorkspace(w.owner, w.id, (context) =>
        createApiToken(context, {
          name: `Token ${scopes.join(" ")}`,
          scopes: scopes as never,
          expiresInDays: 30,
        }),
      );
    const settings = (await issue(["read", "workspace:settings"])).secret;
    const reader = (await issue(["read"])).secret;
    const patch = (secret: string) =>
      environmentPatch(
        new NextRequest(`${origin}/api/v1/environments/${ENV}`, {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${secret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ idleAfterSeconds: 900 }),
        }),
        { params: Promise.resolve({ slug: ENV }) },
      );
    expect((await patch(reader)).status).toBe(403);
    const changed = await patch(settings);
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({
      environment: ENV,
      idle_after_seconds: 900,
    });
    const read = await environmentRoute(
      new NextRequest(`${origin}/api/v1/environments/${ENV}`, {
        headers: { authorization: `Bearer ${reader}` },
      }),
      { params: Promise.resolve({ slug: ENV }) },
    );
    expect(await read.json()).toEqual({
      environment: ENV,
      idle_after_seconds: 900,
    });
  });

  test("the API lists active runs for a reader, one project's when asked", async () => {
    const { w, token } = await coordinated(5);
    await access(token, {
      run: "feat/a",
      session: session(),
      event: "PreToolUse",
    });
    const reader = (
      await withWorkspace(w.owner, w.id, (context) =>
        createApiToken(context, {
          name: "Reader",
          scopes: ["read"],
          expiresInDays: 30,
        }),
      )
    ).secret;
    const list = async (query: string) => {
      const response = await activeRoute(
        new NextRequest(`${origin}/api/v1/runs/active?${query}`, {
          headers: { authorization: `Bearer ${reader}` },
        }),
        { params: Promise.resolve({}) },
      );
      return { status: response.status, json: await response.json() };
    };
    const all = await list(`environment=${ENV}`);
    expect(all.status).toBe(200);
    expect(all.json.runs).toHaveLength(1);
    // The API answers in snake_case, like every other read.
    expect(all.json.merge_order).toEqual([ref("feat/a")]);
    expect(all.json.runs[0]).toMatchObject({
      run_id: null,
      activity: { sessions: 1, idle: false },
    });
    expect((await list(`project=${randomUUID()}`)).json.runs).toEqual([]);
    expect((await list("project=not-a-uuid")).status).toBe(422);
  });

  test("another workspace and an unassigned member see nothing", async () => {
    const { w, token } = await coordinated(5);
    const a = { run: "feat/a", session: session() };
    await access(token, { ...a, event: "PreToolUse" });
    await touches(token, { ...a, paths: [sha("x")], locks: ["migrations"] });
    const outsider = await createWorkspace();
    for (const table of ["active_sessions", "run_touches", "path_locks"])
      expect(
        await withWorkspace(outsider.owner, outsider.id, (context) =>
          context.manager.query(`SELECT * FROM nodrail.${table}`),
        ),
        table,
      ).toEqual([]);
    const member = await addMember(w, "viewer");
    expect(
      await readWorkspace(member, w.id, (context) =>
        listActiveRuns(context, ENV),
      ),
    ).toEqual({ runs: [], conflicts: [], mergeOrder: [] });
    for (const table of ["active_sessions", "run_touches", "path_locks"])
      expect(
        await readWorkspace(member, w.id, (context) =>
          context.manager.query(`SELECT * FROM nodrail.${table}`),
        ),
        table,
      ).toEqual([]);
    // An admin sees the whole environment.
    expect(
      (
        await readWorkspace(w.owner, w.id, (context) =>
          listActiveRuns(context, ENV),
        )
      ).runs,
    ).toHaveLength(1);
  });

  test("the sweep ends expired sessions, releases their slots and removes old rows", async () => {
    const { w, token } = await coordinated(1);
    const a = { run: "feat/a", session: session() };
    await access(token, { ...a, event: "PreToolUse" });
    await touches(token, { ...a, paths: [sha("x")], locks: ["migrations"] });
    await admin.query(
      `UPDATE nodrail.active_sessions SET started_at = started_at - interval '2 hours',
         last_seen_at = last_seen_at - interval '2 hours',
         lease_expires_at = clock_timestamp() - interval '1 hour'
       WHERE workspace_id = $1`,
      [w.id],
    );
    await admin.query(
      `UPDATE nodrail.budget_reservations SET expires_at = clock_timestamp() - interval '1 second'
       WHERE workspace_id = $1`,
      [w.id],
    );
    const first = await sweepCoordination();
    expect(first.coordination.ended).toBeGreaterThanOrEqual(1);
    expect(first.coordination.released).toBeGreaterThanOrEqual(1);
    const [session_] = await admin.query(
      "SELECT ended_at FROM nodrail.active_sessions WHERE workspace_id = $1",
      [w.id],
    );
    expect(session_.ended_at).not.toBeNull();
    const [slot] = await admin.query(
      "SELECT state FROM nodrail.budget_reservations WHERE workspace_id = $1",
      [w.id],
    );
    expect(slot.state).toBe("released");
    await admin.query(
      `UPDATE nodrail.active_sessions SET ended_at = ended_at - interval '40 days'
       WHERE workspace_id = $1`,
      [w.id],
    );
    await admin.query(
      `UPDATE nodrail.run_touches SET first_at = first_at - interval '40 days',
         last_at = last_at - interval '40 days' WHERE workspace_id = $1`,
      [w.id],
    );
    await admin.query(
      `UPDATE nodrail.path_locks SET acquired_at = acquired_at - interval '41 days',
         expires_at = clock_timestamp() - interval '40 days' WHERE workspace_id = $1`,
      [w.id],
    );
    await sweepCoordination();
    for (const table of ["active_sessions", "run_touches", "path_locks"])
      expect(
        await admin.query(
          `SELECT 1 FROM nodrail.${table} WHERE workspace_id = $1`,
          [w.id],
        ),
        table,
      ).toEqual([]);
  });
});

test("the coordination migration goes up and down", async () => {
  await withScratchDatabase(
    `${backendTestDatabase().database}_coordination`,
    async (urls) => {
      const owner = new DataSource({
        type: "postgres",
        url: urls.owner,
        migrations: [Coordination9999970000000],
        migrationsTableName: "nodrail_migrations",
        migrationsTransactionMode: "each",
      });
      await owner.initialize();
      try {
        const tables = () =>
          owner.query(
            `SELECT table_name FROM information_schema.tables
             WHERE table_schema = 'nodrail'
               AND table_name IN ('active_sessions', 'run_touches', 'path_locks')
             ORDER BY table_name`,
          );
        const columns = () =>
          owner.query(
            `SELECT table_name, column_name FROM information_schema.columns
             WHERE table_schema = 'nodrail'
               AND ((table_name = 'environments' AND column_name = 'idle_after_seconds')
                 OR (table_name = 'budget_reservations' AND column_name = 'expires_at'))
             ORDER BY table_name`,
          );
        expect(await tables()).toHaveLength(3);
        expect(await columns()).toHaveLength(2);
        await owner.undoLastMigration();
        expect(await tables()).toEqual([]);
        expect(await columns()).toEqual([]);
        await owner.runMigrations();
        expect(await tables()).toHaveLength(3);
        const [rls] = await owner.query(
          `SELECT bool_and(relrowsecurity AND relforcerowsecurity) AS forced
           FROM pg_class WHERE relname IN ('active_sessions', 'run_touches', 'path_locks')`,
        );
        expect(rls.forced).toBe(true);
      } finally {
        await owner.destroy();
      }
    },
  );
});
