import { createHash } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessChecks } from "../src/hook-access.ts";
import { MAIN_AGENT } from "../src/runs.ts";
import { sessionRef } from "../src/session-ref.ts";
import type { HookConnection } from "../src/hook-connection.ts";

const cloud = {
  decide: "cloud",
  enforce: "on",
  url: "https://nodrail.example",
  lock: "../nodrail.lock.yaml",
  workspace: "test",
  environment: "dev",
  project_id: "63ae0d29-ab7d-4487-83d0-1780ba28441a",
  policy_digest: "a".repeat(64),
  workspace_revision: "b".repeat(64),
} satisfies HookConnection;

const remote = {
  url: cloud.url,
  token: "fixture",
  workspaceRevision: cloud.workspace_revision,
};

const reply = {
  agent: "worker",
  paused: false,
  workspace: cloud.workspace,
  environment: cloud.environment,
  project_id: cloud.project_id,
};

function check(send: typeof fetch) {
  return accessChecks(
    {
      url: cloud.url,
      token: "fixture",
      workspaceRevision: cloud.workspace_revision,
      fetch: send,
    },
    cloud,
    "entry",
  );
}

describe("connected access checks", () => {
  test("only a connected hook requests access", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const config = {
      url: cloud.url,
      token: "fixture",
      workspaceRevision: cloud.workspace_revision,
      fetch,
    };
    await expect(accessChecks(null, cloud)("{}")).resolves.toEqual({});
    await expect(accessChecks(config, null)("{}")).resolves.toEqual({});
    await expect(
      accessChecks(config, { decide: "local", enforce: "on" })("{}"),
    ).resolves.toEqual({});
    expect(fetch).not.toHaveBeenCalled();
  });

  test("without an entry, the root session goes out as the session agent", async () => {
    const asked: (string | null)[] = [];
    const fetch: typeof globalThis.fetch = async (url, init) => {
      asked.push(new URL(new Request(url, init).url).searchParams.get("agent"));
      return Response.json({ ...reply, agent: "main", project_id: null });
    };
    const config = { ...remote, fetch };
    await accessChecks(config, cloud)("{}");
    await accessChecks(config, cloud)('{"agent_id":"step"}');
    // As the local hook names it (MAIN_AGENT), never the machine's agent.
    expect(asked).toEqual([MAIN_AGENT, null]);
  });

  test.each([
    ["invalid JSON", "{", "entry"],
    ["unnamed delegate", '{"agent_id":"step"}', null],
    ["named delegate", '{"agent_id":"step","agent_type":"Worker"}', "worker"],
  ])("resolves the caller for %s", async (_label, stdin, candidate) => {
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const request = new Request(url, init);
      const query = new URL(request.url).searchParams;
      expect(query.get("agent")).toBe(candidate);
      expect(query.get("call")).toMatch(/^claude-code:[a-f0-9-]{36}$/);
      expect(query.get("policy_digest")).toBe(cloud.policy_digest);
      expect(request.headers.get("authorization")).toBe("Bearer fixture");
      expect(request.redirect).toBe("error");
      return Response.json({
        ...reply,
        project_id: null,
        admission_id: "receipt",
      });
    };
    expect(await check(fetch)(stdin)).toEqual({
      caller: "worker",
      admission: {
        id: "receipt",
        call: expect.stringMatching(/^claude-code:/),
      },
    });
  });

  test.each([
    { workspace: "other" },
    { environment: "prod" },
    { project_id: "9bfc0cd6-4920-4a33-9102-f940317513cf" },
  ])("rejects a response bound to %o", async (binding) => {
    expect(
      await check(async () => Response.json({ ...reply, ...binding }))("{}"),
    ).toEqual({
      accessRefusal: expect.stringContaining(
        "different project or environment",
      ),
    });
  });

  test.each([
    [undefined, undefined, ["worker"], "access for worker is paused."],
    [[], undefined, ["worker"], "access for worker is paused."],
    [["other"], "project paused", ["other"], "project paused"],
  ] as const)(
    "reports a pause with agent list %o",
    async (agents, reason, expected, message) => {
      const fetch = async () =>
        Response.json({
          ...reply,
          paused: true,
          paused_agents: agents,
          reason,
        });
      expect(await check(fetch)("{}")).toEqual({
        caller: "worker",
        pausedAgents: expected,
        accessRefusal: `Nodrail: ${message}`,
      });
    },
  );

  test("a stopped run's refusal carries the admission, so its run records it", async () => {
    const stopped = accessChecks(
      {
        ...remote,
        fetch: async () =>
          Response.json({
            ...reply,
            admission_id: "receipt",
            run_stopped: {
              at: "2026-11-29T10:00:00.000Z",
              by: "guard",
              guard: "no-repeats",
              reason: "guard no-repeats: shell ran with the same input 3 times",
            },
          }),
      },
      cloud,
      "entry",
      { env: { NODRAIL_RUN: "acme/app/feat-x" } },
    );
    expect(
      await stopped(JSON.stringify({ session_id: "s", tool_use_id: "t" })),
    ).toEqual({
      caller: "worker",
      admission: {
        id: "receipt",
        call: expect.stringMatching(/^claude-code:/),
      },
      accessRefusal: expect.stringContaining("run acme/app/feat-x was stopped"),
      accessDenial: { kind: "run_stopped", by: "guard", guard: "no-repeats" },
    });
  });

  test("a full run limit says which limit, with its counts", async () => {
    const limited = await check(async () =>
      Response.json({
        ...reply,
        admission_id: "receipt",
        run_limit: { id: "two-runs", max: 2, active: 2, across: "project" },
      }),
    )("{}");
    expect(limited).toMatchObject({
      admission: { id: "receipt" },
      accessDenial: { kind: "run_limit", id: "two-runs", active: 2, max: 2 },
    });
  });

  test.each([
    [
      409,
      { error: { code: "RULE_CHANGED", message: "Run nodrail apply" } },
      "Run nodrail apply",
    ],
    [404, { error: {} }, "fresh agent access status is unavailable"],
    [200, { agent: "" }, "fresh agent access status is unavailable"],
  ] as const)(
    "fails closed for an access response with status %i",
    async (status, body, message) => {
      expect(
        await check(async () => Response.json(body, { status }))("{}"),
      ).toEqual({
        accessRefusal: expect.stringContaining(message),
      });
    },
  );

  /** Access checks with `env`, and each query they sent. */
  function recorded(env: Record<string, string>) {
    const seen: URLSearchParams[] = [];
    const fetch: typeof globalThis.fetch = async (url) => {
      seen.push(new URL(new Request(url).url).searchParams);
      return Response.json(reply);
    };
    return {
      seen,
      checks: accessChecks({ ...remote, fetch }, cloud, "entry", { env }),
    };
  }

  test("names the run and the hashed session, never the raw id", async () => {
    const { seen, checks } = recorded({ NODRAIL_RUN: "acme/app/feat-x" });
    await checks(JSON.stringify({ session_id: "session-1", cwd: "/" }));
    await checks(JSON.stringify({ cwd: "/" }));
    expect(seen[0]!.get("run")).toBe("acme/app/feat-x");
    expect(seen[0]!.get("session")).toBe(sessionRef("session-1"));
    expect(seen[0]!.toString()).not.toContain("session-1");
    // Without a session the run is still named, for its stop, but there is
    // no session to join.
    expect(seen[1]!.get("run")).toBe("acme/app/feat-x");
    expect(seen[1]!.has("session")).toBe(false);
  });

  test("outside git, the session's own run is named", async () => {
    const folder = mkdtempSync(join(tmpdir(), "nodrail-access-"));
    const { seen, checks } = recorded({
      HOME: folder,
      NODRAIL_LEDGER: join(folder, "ledger"),
    });
    await checks(JSON.stringify({ session_id: "s2", cwd: folder }));
    expect(seen[0]!.get("run")).toBe("session:s2");
    expect(seen[0]!.get("session")).toBe(sessionRef("s2"));
  });
});

describe("the access check's run and session", () => {
  // A folder of its own: the shared temp folder is never where a run is pinned.
  const folder = () => mkdtempSync(join(tmpdir(), "nodrail-access-"));
  const queried = async (stdin: string, env: Record<string, string> = {}) => {
    let query = new URLSearchParams();
    await accessChecks(
      {
        url: cloud.url,
        token: "t",
        workspaceRevision: cloud.workspace_revision,
        fetch: async (url) => {
          query = new URL(url as string).searchParams;
          return Response.json({
            agent: "a",
            paused: false,
            workspace: "test",
            environment: "dev",
            project_id: null,
          });
        },
      },
      cloud,
      "entry",
      { host: "claude-code", env },
    )(stdin);
    return query;
  };

  test("are sent with the event as digests of the session, never the id", async () => {
    const query = await queried(
      JSON.stringify({
        session_id: "secret-session",
        cwd: folder(),
        hook_event_name: "SubagentStart",
      }),
      { NODRAIL_RUN: "feat/x" },
    );
    expect(query.get("run")).toBe("feat/x");
    expect(query.get("session")).toBe(
      createHash("sha256").update("secret-session").digest("hex").slice(0, 32),
    );
    expect(query.get("event")).toBe("SubagentStart");
    expect([...query.values()].join(" ")).not.toContain("secret-session");
  });

  test("are left out without a session or a run, a folder defaults to the hook's, and an unknown event isn't named", async () => {
    expect((await queried(JSON.stringify({ cwd: folder() }))).has("run")).toBe(
      false,
    );
    const here = await queried(JSON.stringify({ session_id: "s" }), {
      NODRAIL_RUN: "here",
    });
    expect(here.get("run")).toBe("here");
    expect(here.get("session")).toBe(sessionRef("s"));
    const other = await queried(
      JSON.stringify({
        session_id: "s",
        cwd: folder(),
        hook_event_name: "PermissionRequest",
      }),
      { NODRAIL_RUN: "r" },
    );
    expect(other.get("run")).toBe("r");
    expect(other.has("event")).toBe(false);
  });
});
