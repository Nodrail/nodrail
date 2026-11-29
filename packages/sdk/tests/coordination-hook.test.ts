import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { hookCommand } from "../src/hook-command.ts";
import { compilePolicies } from "../src/yaml.ts";
import { homeAt } from "./run-cli.ts";
import {
  HOOK_DESTINATION,
  writeHookConnection,
} from "./support/hook-connection.ts";

// Run limits and path locks at the hook: what a connected hook asks the
// control plane (digests and ids only) and how it answers the host; and
// what a hook without a control plane does with a policy that has them.

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

afterEach(() => vi.unstubAllGlobals());

const policyFor = (root: string, extra = "") => `- required_engine_version: 6
- rule: The frozen migration stays as it is
  id: frozen
  tool: files
  operation: file.edit
  resource: { kind: file, match: exact, value: ${JSON.stringify(join(root, "db", "migrations", "frozen.sql"))} }
  effect: deny
- rule: Edit files
  id: edit
  tool: files
  operation: file.edit
  resource: { kind: file, match: any }
  effect: allow
- path_lock: Migrations one run at a time
  id: migrations
  exclusive_paths: ["db/migrations/**"]
${extra}`;

const RUN_LIMIT = `- run_limit: Two runs at a time
  id: two-runs
  max_active_runs: 2
  across: project
`;

type Reply = (url: URL, body: unknown) => Response | undefined;

/** The access check's answer, with these fields changed. */
const accessAnswer = (fields: object = {}) =>
  Response.json({
    agent: "host-test",
    paused: false,
    workspace: "example",
    environment: "dev",
    project_id: null,
    run_limit: null,
    ...fields,
  });

/** Answers the requests to one endpoint, and leaves the rest as they were. */
const answering =
  (endpoint: string, answer: (url: URL) => Response | undefined): Reply =>
  (url) =>
    url.pathname.endsWith(endpoint) ? answer(url) : undefined;

/** The touches answer when another run holds the migrations lock. */
const heldBy = (holder_run: string | null) =>
  answering("/touches", () =>
    Response.json({
      locks: [{ id: "migrations", state: "held", holder_run }],
    }),
  );

/** A full run limit, as the access check answers it. */
const fullLimit = (across: string, fields: object = {}) =>
  accessAnswer({
    ...fields,
    run_limit: { id: "two-runs", max: 2, active: 2, across },
  });

function setup(
  options: { mode?: "on" | "watch"; extra?: string; reply?: Reply } = {},
) {
  // The disk's own spelling (no 8.3 short names on Windows), as the engine sees it.
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-coord-")),
  );
  const restoreHome = homeAt(root);
  onTestFinished(() => {
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  });
  spawnSync("git", ["init", "-q"], { cwd: root });
  const policy = policyFor(root, options.extra);
  const policyDigest = sha(policy);
  const file = writeHookConnection(root, policy, options.mode);
  const rules = join(root, "rules.yaml");
  writeFileSync(rules, policy);
  const compiled = compilePolicies([{ name: "rules.yaml", text: policy }]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  writeFileSync(join(root, "detached-sender.test.mjs"), "");

  const sent: { path: string; query: URLSearchParams; body: unknown }[] = [];
  const send = vi.fn(async (raw: string, init: RequestInit = {}) => {
    const url = new URL(raw);
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    sent.push({ path: url.pathname, query: url.searchParams, body });
    const custom = options.reply?.(url, body);
    if (custom) return custom;
    if (url.pathname.endsWith("/runtime/policy"))
      return Response.json({ source: { text: policy, digest: policyDigest } });
    if (url.pathname.endsWith("/runtime/access")) return accessAnswer();
    if (url.pathname.endsWith("/runtime/touches"))
      return Response.json({
        locks: (body as { locks: string[] }).locks.map((id) => ({
          id,
          state: "granted",
          holder_run: null,
        })),
      });
    return Response.json({ results: [] });
  });
  vi.stubGlobal("fetch", send);
  const env = {
    NODRAIL_LEDGER: join(root, "runs"),
    NODRAIL_RUN: "acme/app/feat-a",
    HOST_TOKEN: "test-token",
    NODRAIL_URL: HOOK_DESTINATION.url,
  };
  const run = async (input: Record<string, unknown>) => {
    let stdout = "";
    let stderr = "";
    const code = await hookCommand(
      {
        values: options.mode ? { connect: file } : { report: file },
        now: new Date(),
        paths: [rules],
      },
      {
        env,
        self: [join(root, "detached-sender.test.mjs")],
        readStdin: async () =>
          JSON.stringify({ session_id: "session-1", cwd: root, ...input }),
        write: (text) => {
          stdout += text;
        },
        writeError: (text) => {
          stderr += text;
        },
      },
      async () => ({ document: compiled.document, policyDigest }),
    );
    return { code, stdout, stderr };
  };
  const edit = (path: string, id = "t1") =>
    run({
      hook_event_name: "PreToolUse",
      tool_use_id: id,
      tool_name: "Edit",
      tool_input: {
        file_path: join(root, path),
        old_string: "a",
        new_string: "private content",
      },
    });
  return { root, run, edit, sent, send };
}

const reason = (stdout: string) =>
  stdout
    ? (
        JSON.parse(stdout) as {
          hookSpecificOutput: { permissionDecisionReason?: string };
        }
      ).hookSpecificOutput.permissionDecisionReason
    : undefined;

describe("a connected hook", () => {
  test("reports a change's path digests with its run and session, and takes the lock it matched", async () => {
    const { edit, sent, root } = setup({ mode: "on" });
    const answer = await edit("db/migrations/1.sql");
    expect(answer).toMatchObject({ code: 0, stdout: "" });
    const access = sent.find(({ path }) => path.endsWith("/runtime/access"))!;
    expect(access.query.get("run")).toBe("acme/app/feat-a");
    expect(access.query.get("session")).toBe(sha("session-1").slice(0, 32));
    expect(access.query.get("event")).toBe("PreToolUse");
    const touches = sent.find(({ path }) => path.endsWith("/runtime/touches"))!;
    expect(touches.body).toEqual({
      run: "acme/app/feat-a",
      session: sha("session-1").slice(0, 32),
      paths: [sha("db/migrations/1.sql")],
      locks: ["migrations"],
      // A repository with no remote is named by its git folder's digest.
      repository: sha(`local:${join(root, ".git")}`),
    });
    // Only digests and ids leave: no path and no content.
    expect(JSON.stringify(touches.body)).not.toMatch(/migrations\/|private/);
  });

  test("a change that never ran gives back its touches and the lock it took", async () => {
    let fresh = true;
    const { edit, run, sent, root } = setup({
      mode: "on",
      reply: answering("/runtime/touches", () =>
        Response.json({
          locks: [
            {
              id: "migrations",
              state: "granted",
              holder_run: null,
              ...(fresh ? { fresh: true } : {}),
            },
          ],
        }),
      ),
    });
    const releases = () =>
      sent
        .filter(({ path }) => path.endsWith("/runtime/touches/release"))
        .map(({ body }) => body as { paths: string[]; locks: string[] });
    const outcome = (hook_event_name: string, tool_use_id: string) =>
      run({
        hook_event_name,
        tool_use_id,
        tool_name: "Edit",
        tool_input: { file_path: join(root, "db/migrations/1.sql") },
      });
    const touched = [sha("db/migrations/1.sql")];
    // It ran: what it told stands.
    expect((await edit("db/migrations/1.sql", "ran")).stdout).toBe("");
    await outcome("PostToolUse", "ran");
    await run({ hook_event_name: "Stop" });
    expect(releases()).toEqual([]);
    // It failed: given back at once.
    await edit("db/migrations/1.sql", "failed");
    await outcome("PostToolUseFailure", "failed");
    expect(releases()).toMatchObject([
      { paths: touched, locks: ["migrations"], run: "acme/app/feat-a" },
    ]);
    // The host never ran it (its own permissions refused it): no outcome
    // comes, so the end of the turn gives it back.
    await edit("db/migrations/1.sql", "refused");
    await run({ hook_event_name: "Stop" });
    expect(releases()).toHaveLength(2);
    expect(releases()[1]).toMatchObject({
      paths: touched,
      locks: ["migrations"],
    });
    // A lock the run held already isn't the call's to give back.
    fresh = false;
    await edit("db/migrations/1.sql", "renewed");
    await outcome("PostToolUseFailure", "renewed");
    expect(releases()[2]).toMatchObject({ paths: touched, locks: [] });
    // Only digests and ids leave.
    expect(JSON.stringify(releases())).not.toMatch(/migrations\/|private/);
  });

  test("a lock another run holds denies the change and names the holder", async () => {
    const { edit } = setup({
      mode: "on",
      reply: heldBy("acme/app/feat-b"),
    });
    const answer = await edit("db/migrations/1.sql");
    expect(reason(answer.stdout)).toBe(
      "Nodrail: path lock migrations is held by run acme/app/feat-b. Work on other files until that run ends, then retry.",
    );
  });

  test("the rules' own deny comes first, before a held lock", async () => {
    const { edit } = setup({
      mode: "on",
      reply: heldBy(null),
    });
    const answer = await edit("db/migrations/frozen.sql");
    expect(reason(answer.stdout)).toContain("rule frozen denies");
    expect(reason(answer.stdout)).not.toContain("path lock");
  });

  test("a change the rules deny tells nothing and takes no lock", async () => {
    const { edit, sent } = setup({ mode: "on" });
    const answer = await edit("db/migrations/frozen.sql");
    expect(reason(answer.stdout)).toContain("rule frozen denies");
    expect(sent.some(({ path }) => path.endsWith("/touches"))).toBe(false);
  });

  test("a change a budget denies takes no lock either", async () => {
    const { edit, sent } = setup({
      mode: "on",
      extra: `- budget: One edit a run
  id: one-edit
  per: run
  tool_calls: 1
  otherwise: deny
`,
    });
    expect((await edit("db/migrations/1.sql")).stdout).toBe("");
    const denied = await edit("db/migrations/2.sql", "t2");
    expect(reason(denied.stdout)).toContain("one-edit");
    expect(
      sent
        .filter(({ path }) => path.endsWith("/touches"))
        .map(({ body }) => (body as { paths: string[] }).paths),
    ).toEqual([[sha("db/migrations/1.sql")]]);
  });

  test("with locks to ask for, no answer denies; without, overlaps are only reported", async () => {
    const { edit, sent } = setup({
      mode: "on",
      reply: answering("/touches", () => new Response("down", { status: 503 })),
    });
    expect(reason((await edit("db/migrations/1.sql")).stdout)).toBe(
      "Nodrail: the control plane could not confirm this run's path locks, so this change is blocked. Restore connectivity, then retry.",
    );
    expect(await edit("src/app.ts", "t2")).toMatchObject({ stdout: "" });
    expect(
      sent.filter(({ path }) => path.endsWith("/touches")).at(-1)?.body,
    ).toMatchObject({ paths: [sha("src/app.ts")], locks: [] });
  });

  test("a call that changes no file sends no touches", async () => {
    const { run, sent } = setup({ mode: "on" });
    await run({
      hook_event_name: "PreToolUse",
      tool_use_id: "r1",
      tool_name: "Read",
      tool_input: { file_path: "/etc/hosts" },
    });
    expect(sent.some(({ path }) => path.endsWith("/touches"))).toBe(false);
  });

  test("a full run limit denies the call with its reason", async () => {
    const { edit } = setup({
      mode: "on",
      extra: RUN_LIMIT,
      // A full limit is said ahead of a pause.
      reply: answering("/access", () =>
        fullLimit("project", {
          paused: true,
          reason: "Access for host-test is paused.",
        }),
      ),
    });
    expect(reason((await edit("src/app.ts")).stdout)).toBe(
      "Nodrail: run limit two-runs: 2 of 2 runs are active in project. Wait for one to finish or end an idle session, then retry.",
    );
  });

  test("SessionStart and SessionEnd are heartbeats; a full limit is told at the start", async () => {
    const { run, sent } = setup({
      mode: "on",
      extra: RUN_LIMIT,
      reply: answering("/access", (url) =>
        url.searchParams.get("event") === "SessionStart"
          ? fullLimit("environment")
          : undefined,
      ),
    });
    const start = await run({
      hook_event_name: "SessionStart",
      source: "startup",
    });
    expect(start.code).toBe(0);
    expect(JSON.parse(start.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext:
          "Nodrail: run limit two-runs: 2 of 2 runs are active in environment. Wait for one to finish or end an idle session, then retry.",
      },
    });
    const end = await run({ hook_event_name: "SessionEnd", reason: "exit" });
    expect(end).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(
      sent
        .filter(({ path }) => path.endsWith("/access"))
        .map(({ query }) => query.get("event")),
    ).toEqual(["SessionStart", "SessionEnd"]);
  });

  test("a prompt, a notice and a stop are heartbeats, answered quietly; so is a subagent's start", async () => {
    const { run, sent } = setup({ mode: "on", extra: RUN_LIMIT });
    for (const hook_event_name of ["UserPromptSubmit", "Notification", "Stop"])
      expect(await run({ hook_event_name, prompt: "secret words" })).toEqual({
        code: 0,
        stdout: "",
        stderr: "",
      });
    await run({
      hook_event_name: "SubagentStart",
      agent_id: "a1",
      agent_type: "reviewer",
    });
    const beats = sent.filter(({ path }) => path.endsWith("/access"));
    expect(beats.map(({ query }) => query.get("event"))).toEqual([
      "UserPromptSubmit",
      "Notification",
      "Stop",
      "SubagentStart",
    ]);
    for (const { query } of beats) {
      expect(query.get("run")).toBe("acme/app/feat-a");
      expect(query.get("session")).toBe(sha("session-1").slice(0, 32));
    }
    // A heartbeat carries no prompt.
    expect(JSON.stringify(beats.map(({ query }) => [...query]))).not.toContain(
      "secret",
    );
  });

  test("a heartbeat that fails never blocks a prompt or a stop", async () => {
    const { run } = setup({
      mode: "on",
      // Neither the policy nor the access check answers.
      reply: (url) =>
        /\/runtime\/(access|policy)$/.test(url.pathname)
          ? new Response("down", { status: 503 })
          : undefined,
    });
    for (const hook_event_name of ["UserPromptSubmit", "Notification", "Stop"])
      expect(await run({ hook_event_name })).toMatchObject({
        code: 0,
        stdout: "",
      });
  });

  test("with a run limit, a call whose run can't be told is denied without asking", async () => {
    const { run, sent } = setup({ mode: "on", extra: RUN_LIMIT });
    const answer = await run({
      session_id: "",
      hook_event_name: "PreToolUse",
      tool_use_id: "b1",
      tool_name: "Bash",
      tool_input: { command: "ls" },
    });
    expect(reason(answer.stdout)).toBe(
      "Nodrail: this policy limits active runs, but this call's run can't be told (it has no session id or working folder, or git didn't answer), so it is blocked.",
    );
    expect(sent.some(({ path }) => path.endsWith("/access"))).toBe(false);
  });

  test("in watch mode a held lock is reported, never enforced", async () => {
    const { edit } = setup({
      mode: "watch",
      reply: heldBy(null),
    });
    expect((await edit("db/migrations/1.sql")).stdout).toBe("");
  });
});

describe("a hook without a control plane", () => {
  test("denies every call a run limit covers", async () => {
    const { edit, run } = setup({ extra: RUN_LIMIT });
    const needs =
      "Nodrail: run limits and path locks are enforced only on a control-plane-managed connection.";
    expect(reason((await edit("src/app.ts")).stdout)).toBe(needs);
    expect(
      reason(
        (
          await run({
            hook_event_name: "PreToolUse",
            tool_use_id: "b1",
            tool_name: "Bash",
            tool_input: { command: "ls" },
          })
        ).stdout,
      ),
    ).toBe(needs);
  });

  test("denies the changes a path lock covers, and only those", async () => {
    const { edit, sent } = setup();
    expect(reason((await edit("db/migrations/1.sql")).stdout)).toBe(
      "Nodrail: run limits and path locks are enforced only on a control-plane-managed connection.",
    );
    expect((await edit("src/app.ts", "t2")).stdout).toBe("");
    expect(sent.some(({ path }) => path.endsWith("/touches"))).toBe(false);
  });

  test("answers SessionStart and SessionEnd quietly", async () => {
    const { run } = setup({ extra: RUN_LIMIT });
    expect(await run({ hook_event_name: "SessionStart" })).toEqual({
      code: 0,
      stdout: "",
      stderr: "",
    });
  });
});
