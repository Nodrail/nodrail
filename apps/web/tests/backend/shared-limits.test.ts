// The tables shared limits, unanswered calls and signed answers are kept in:
// one workspace never reads or writes another's, people see only their
// agents' rows and never a private key, each role has the least it needs,
// and no column takes a command, an argument or a key's value.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, test } from "vitest";
import { describeToolCall } from "@nodrail/sdk/actions";
import { readWorkspace, withWorkspace } from "@/server/db/context";
import { sweepCoordination } from "@/server/maintenance/coordination";
import { ActiveCall } from "@/server/db/coordination-entities";
import { UnansweredCall } from "@/server/db/unanswered-entities";
import { applyRetention } from "@/server/maintenance/retention";
import {
  addMember,
  admin,
  createAgent,
  createWorkspace,
  useDatabase,
  type Person,
  type TestAgent,
  type TestWorkspace,
} from "./world";

useDatabase();

const TABLES = ["active_calls", "unanswered_calls", "workspace_signing_keys"];
const hex = (length: number) =>
  randomUUID().replaceAll("-", "").repeat(2).slice(0, length);

type Row = Record<string, unknown>;
const from = (w: TestWorkspace, agent: TestAgent) => ({
  workspace_id: w.id,
  environment_id: w.environmentId,
  installation_id: agent.installationId,
  agent_id: agent.id,
  run_ref: hex(32),
});
const call = (w: TestWorkspace, agent: TestAgent, row: Row = {}) => ({
  ...from(w, agent),
  limit_id: "heavy",
  value_digest: hex(64),
  call_digest: hex(64),
  session_ref: hex(32),
  lease_expires_at: new Date(Date.now() + 600_000),
  ...row,
});
const unanswered = (w: TestWorkspace, agent: TestAgent, row: Row = {}) => ({
  ...from(w, agent),
  event_digest: hex(64),
  tool: "shell",
  operation: "command.run",
  entries: JSON.stringify(["heavy", "daily"]),
  occurred_at: new Date(),
  ...row,
});
const key = (w: TestWorkspace, row: Row = {}) => ({
  workspace_id: w.id,
  public_key: "A".repeat(43),
  secret_sealed: `v2:${hex(8)}:${"b".repeat(80)}`,
  activated_at: new Date(),
  ...row,
});

type Runs = { query(sql: string, params?: unknown[]): Promise<unknown> };
const insert = (runner: Runs, table: string, row: Row) =>
  runner.query(
    `INSERT INTO nodrail.${table} (${Object.keys(row).join(", ")})
     VALUES (${Object.keys(row)
       .map((_, index) => `$${index + 1}`)
       .join(", ")})`,
    Object.values(row),
  );
const asApp = (w: TestWorkspace, sql: string) =>
  withWorkspace(w.owner, w.id, ({ manager }) => manager.query(sql));
const asPerson = (person: Person, w: TestWorkspace, sql: string) =>
  readWorkspace(person, w.id, ({ manager }) => manager.query(sql));

let a: TestWorkspace;
let b: TestWorkspace;
let mine: TestAgent;
let other: TestAgent;
let theirs: TestAgent;
let viewer: Person;

beforeAll(async () => {
  a = await createWorkspace();
  b = await createWorkspace();
  viewer = await addMember(a, "viewer");
  mine = await createAgent(a, "mine", [viewer]);
  other = await createAgent(a, "other");
  theirs = await createAgent(b, "theirs");
  for (const [w, agents] of [
    [a, [mine, other]],
    [b, [theirs]],
  ] as const)
    // As the application writes them, inside the workspace.
    await withWorkspace(w.owner, w.id, async ({ manager }) => {
      for (const agent of agents) {
        await insert(manager, "active_calls", call(w, agent));
        await insert(manager, "unanswered_calls", unanswered(w, agent));
      }
      await insert(manager, "workspace_signing_keys", key(w));
    });
});

describe("tenant isolation", () => {
  test.each(TABLES)("%s holds only this workspace's rows", async (table) => {
    for (const w of [a, b]) {
      const rows = await asApp(
        w,
        `SELECT DISTINCT workspace_id FROM nodrail.${table}`,
      );
      expect(rows).toEqual([{ workspace_id: w.id }]);
    }
  });

  test("a row for another workspace, or with its installation, is refused", async () => {
    for (const [table, row] of [
      ["active_calls", call(b, theirs)],
      ["unanswered_calls", unanswered(b, theirs)],
      ["workspace_signing_keys", key(b)],
    ] as const)
      await expect(
        withWorkspace(a.owner, a.id, ({ manager }) =>
          insert(manager, table, row),
        ),
        table,
      ).rejects.toThrow(/row-level security/);
    for (const [table, row] of [
      ["active_calls", call(a, theirs)],
      ["unanswered_calls", unanswered(a, theirs)],
    ] as const)
      await expect(
        withWorkspace(a.owner, a.id, ({ manager }) =>
          insert(manager, table, row),
        ),
        table,
      ).rejects.toThrow(/foreign key/);
  });

  test("another workspace's rows can't be removed or retired", async () => {
    await asApp(
      a,
      `DELETE FROM nodrail.active_calls WHERE workspace_id = '${b.id}'`,
    );
    await asApp(
      a,
      `UPDATE nodrail.workspace_signing_keys
       SET retired_at = clock_timestamp(), secret_sealed = NULL
       WHERE workspace_id = '${b.id}'`,
    );
    expect(
      await asApp(b, "SELECT count(*)::int AS n FROM nodrail.active_calls"),
    ).toEqual([{ n: 1 }]);
    expect(
      await asApp(b, "SELECT retired_at FROM nodrail.workspace_signing_keys"),
    ).toEqual([{ retired_at: null }]);
  });

  test("a person sees only their agents' calls", async () => {
    for (const table of ["active_calls", "unanswered_calls"]) {
      const sql = `SELECT agent_id FROM nodrail.${table}`;
      expect(await asPerson(viewer, a, sql), table).toEqual([
        { agent_id: mine.id },
      ]);
      expect(await asPerson(a.owner, a, sql), table).toHaveLength(2);
    }
  });
});

describe("least privilege", () => {
  test("people read a signing key's public half only, and write nothing", async () => {
    expect(
      await asPerson(
        viewer,
        a,
        "SELECT public_key, retired_at FROM nodrail.workspace_signing_keys",
      ),
    ).toEqual([{ public_key: "A".repeat(43), retired_at: null }]);
    for (const sql of [
      "SELECT secret_sealed FROM nodrail.workspace_signing_keys",
      "SELECT value_digest FROM nodrail.active_calls",
      "SELECT call_digest FROM nodrail.active_calls",
      "SELECT * FROM nodrail.active_calls",
      "UPDATE nodrail.active_calls SET lease_expires_at = now()",
      "SELECT subject_value_digest FROM nodrail.contract_events",
      "DELETE FROM nodrail.active_calls",
      "DELETE FROM nodrail.unanswered_calls",
    ])
      await expect(asPerson(a.owner, a, sql), sql).rejects.toThrow(
        /permission denied/,
      );
    await asPerson(
      a.owner,
      a,
      "SELECT subject_key FROM nodrail.contract_events",
    );
    expect(
      await asPerson(
        viewer,
        a,
        "SELECT limit_id, lease_expires_at > started_at AS held FROM nodrail.active_calls",
      ),
    ).toEqual([{ limit_id: "heavy", held: true }]);
  });

  test("the application holds a call's place longer, never past a day", async () => {
    const extend = (hours: number) =>
      asApp(
        a,
        `UPDATE nodrail.active_calls
         SET lease_expires_at = started_at + interval '${hours} hours'`,
      );
    await extend(24);
    await expect(extend(25)).rejects.toThrow(/active_calls_times/);
  });

  test.each([
    "UPDATE nodrail.active_calls SET started_at = now()",
    "UPDATE nodrail.active_calls SET value_digest = value_digest",
    "UPDATE nodrail.unanswered_calls SET entries = '[]'",
    "DELETE FROM nodrail.unanswered_calls",
    "UPDATE nodrail.workspace_signing_keys SET public_key = public_key",
    "DELETE FROM nodrail.workspace_signing_keys",
    "UPDATE nodrail.contract_events SET subject_key = NULL",
  ])("the application can't: %s", async (sql) => {
    await expect(asApp(a, sql)).rejects.toThrow(/permission denied/);
  });

  test("the application can't date a call or a record: the database does", async () => {
    const later = new Date(Date.now() + 365 * 86_400_000);
    const asApplication = (table: string, row: Row) =>
      withWorkspace(a.owner, a.id, ({ manager }) =>
        insert(manager, table, row),
      );
    for (const [table, row] of [
      [
        "active_calls",
        call(a, mine, {
          started_at: later,
          lease_expires_at: new Date(later.getTime() + 600_000),
        }),
      ],
      ["unanswered_calls", unanswered(a, mine, { received_at: later })],
    ] as const)
      await expect(asApplication(table, row), table).rejects.toThrow(
        /permission denied/,
      );
    await expect(
      asApplication("active_calls", call(a, mine, { lease_expires_at: later })),
    ).rejects.toThrow(/active_calls_times/);

    // The entities leave both columns out, so they still insert.
    const w = await createWorkspace();
    const agent = await createAgent(w, "entity");
    const ids = {
      workspaceId: w.id,
      environmentId: w.environmentId,
      installationId: agent.installationId,
      agentId: agent.id,
      runRef: hex(32),
    };
    await withWorkspace(w.owner, w.id, async ({ manager }) => {
      await manager.insert(ActiveCall, {
        ...ids,
        limitId: "heavy",
        valueDigest: hex(64),
        callDigest: hex(64),
        sessionRef: hex(32),
        leaseExpiresAt: new Date(Date.now() + 600_000),
      });
      await manager.insert(UnansweredCall, {
        ...ids,
        eventDigest: hex(64),
        tool: "shell",
        operation: "command.run",
        entries: [],
        occurredAt: new Date(),
      });
    });
    for (const [table, column] of [
      ["active_calls", "started_at"],
      ["unanswered_calls", "received_at"],
    ])
      expect(
        await asApp(
          w,
          `SELECT ${column} BETWEEN now() - interval '1 minute' AND clock_timestamp() AS now
           FROM nodrail.${table}`,
        ),
        table,
      ).toEqual([{ now: true }]);
  });

  test("no other role reaches the private key", async () => {
    const readers: { role: string }[] = await admin.query(
      `SELECT rolname AS role FROM pg_roles
       WHERE rolname IN ('nodrail_app', 'nodrail_auth', 'nodrail_member_read',
                         'nodrail_maintenance', 'nodrail_notifier')
         AND has_column_privilege(rolname, 'nodrail.workspace_signing_keys', 'secret_sealed', 'SELECT')`,
    );
    expect(readers).toEqual([{ role: "nodrail_app" }]);
  });
});

describe("what a row may say", () => {
  const refused = (table: string, row: Row) =>
    expect(insert(admin, table, row), JSON.stringify(row)).rejects.toThrow(
      /violates (check|not-null|unique) constraint|duplicate key/,
    );

  test("a call is digests and a limit's id, never what it ran", async () => {
    for (const row of [
      { value_digest: "ENG-1" },
      { call_digest: "toolu_01" },
      { limit_id: "npm run heavy" },
      { session_ref: "my-session" },
      { subagent_ref: "reviewer" },
      { run_ref: "feat/a" },
      { lease_expires_at: new Date(0) },
      { lease_expires_at: new Date(Date.now() + 25 * 3_600_000) },
    ])
      await refused("active_calls", call(a, mine, row));
    const once = call(a, mine);
    await insert(admin, "active_calls", once);
    await refused("active_calls", { ...once, session_ref: hex(32) });
  });

  test("an unanswered call is a tool, an operation and entry ids", async () => {
    for (const row of [
      { tool: "git push origin" },
      { operation: "rm -rf /tmp/x" },
      { tool: "" },
      { tool: "./deploy.sh" },
      { operation: "--token=abc" },
      { operation: "https://example.test/x" },
      { entries: JSON.stringify(["git push origin"]) },
      { entries: JSON.stringify([["heavy"]]) },
      { entries: JSON.stringify([7]) },
      { entries: JSON.stringify({ command: "ls" }) },
      { event_digest: "x" },
    ])
      await refused("unanswered_calls", unanswered(a, mine, row));
    await insert(
      admin,
      "unanswered_calls",
      unanswered(a, mine, { entries: "[]" }),
    );
  });

  test("every name a host gives a call fits, a server's own included", async () => {
    const named = [
      describeToolCall("Bash", { command: "git push origin main" }),
      describeToolCall("Bash", { command: "a && b | c" }),
      describeToolCall("Write", { file_path: "a.ts", content: "" }, "/work"),
      describeToolCall("WebFetch", { url: "https://example.test/?token=x" }),
      describeToolCall("TodoWrite", {}),
      describeToolCall("Some Tool/v2", {}),
      describeToolCall("mcp__GitHub.com__create pull.request", {}),
      describeToolCall(`mcp__${"s".repeat(90)}__${"t".repeat(200)}`, {}),
      describeToolCall("spawn_agent", {}, null, "codex"),
      describeToolCall("multi_agent_v1send_input", {}, null, "codex"),
      describeToolCall("collaborationwait_agent", {}, null, "codex"),
    ];
    for (const action of named) {
      expect(action).not.toBeNull();
      const { tool, operation } = action!;
      await insert(
        admin,
        "unanswered_calls",
        unanswered(a, mine, { tool, operation }),
      );
    }
  });

  test("a workspace signs with one key, and a retired key has no private half", async () => {
    const w = await createWorkspace();
    await insert(admin, "workspace_signing_keys", key(w));
    await refused("workspace_signing_keys", key(w));
    await refused("workspace_signing_keys", key(w, { retired_at: new Date() }));
    await refused("workspace_signing_keys", key(w, { secret_sealed: null }));
    await refused(
      "workspace_signing_keys",
      key(w, { secret_sealed: "an unsealed key" }),
    );
    await asApp(
      w,
      `UPDATE nodrail.workspace_signing_keys
       SET retired_at = clock_timestamp(), secret_sealed = NULL`,
    );
    await insert(admin, "workspace_signing_keys", key(w));
  });

  test("a new key is published before it signs, and two never sign at once", async () => {
    const w = await createWorkspace();
    const [old, next] = ["O".repeat(43), "N".repeat(43)];
    const keys = () =>
      asPerson(
        w.owner,
        w,
        `SELECT public_key, activated_at IS NOT NULL AS active,
                retired_at IS NOT NULL AS retired
         FROM nodrail.workspace_signing_keys ORDER BY created_at`,
      );
    const retire = `UPDATE nodrail.workspace_signing_keys
      SET retired_at = clock_timestamp(), secret_sealed = NULL
      WHERE public_key = '${old}'`;
    const activate = `UPDATE nodrail.workspace_signing_keys
      SET activated_at = clock_timestamp() WHERE public_key = '${next}'`;
    await withWorkspace(w.owner, w.id, async ({ manager }) => {
      await insert(
        manager,
        "workspace_signing_keys",
        key(w, { public_key: old }),
      );
      await insert(
        manager,
        "workspace_signing_keys",
        key(w, { public_key: next, activated_at: null }),
      );
    });
    // Both can be pinned while only the old one signs.
    expect(await keys()).toEqual([
      { public_key: old, active: true, retired: false },
      { public_key: next, active: false, retired: false },
    ]);
    await refused("workspace_signing_keys", key(w, { activated_at: null }));
    // The unique index on the key that signs, as the application reads it.
    await expect(asApp(w, activate)).rejects.toMatchObject({
      code: "ALREADY_EXISTS",
    });

    await withWorkspace(w.owner, w.id, async ({ manager }) => {
      await manager.query(retire);
      await manager.query(activate);
    });
    expect(await keys()).toEqual([
      { public_key: old, active: true, retired: true },
      { public_key: next, active: true, retired: false },
    ]);
    expect(
      await asApp(
        w,
        `SELECT public_key FROM nodrail.workspace_signing_keys
         WHERE secret_sealed IS NOT NULL`,
      ),
    ).toEqual([{ public_key: next }]);
    // And the next rotation can begin.
    await insert(
      admin,
      "workspace_signing_keys",
      key(w, { activated_at: null }),
    );
  });
});

test("the sweep removes calls whose lease ran out, and retention old records", async () => {
  const w = await createWorkspace();
  const agent = await createAgent(w, "bot");
  const past = (days: number) => new Date(Date.now() - days * 86_400_000);
  await insert(
    admin,
    "active_calls",
    call(w, agent, { started_at: past(2), lease_expires_at: past(1) }),
  );
  await insert(admin, "active_calls", call(w, agent));
  await insert(
    admin,
    "unanswered_calls",
    unanswered(w, agent, { received_at: past(366) }),
  );
  await insert(admin, "unanswered_calls", unanswered(w, agent));
  expect((await sweepCoordination()).coordination.calls).toBeGreaterThan(0);
  expect((await applyRetention()).unanswered).toBeGreaterThan(0);
  for (const table of ["active_calls", "unanswered_calls"])
    expect(
      await asApp(w, `SELECT count(*)::int AS n FROM nodrail.${table}`),
      table,
    ).toEqual([{ n: 1 }]);
});
