// What a connected hook does when the control plane can't answer: blocks,
// unless the entries the call needs are marked `unreachable: allow` (engine
// level 10). Stops and pauses can't be: a call goes ahead only within the
// grace of an answer that said its run and agent go ahead.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { hookCommand } from "../src/hook-command.ts";
import {
  ask,
  BREAKER_MS,
  reachFile,
  reachOf,
  reachRef,
  STOP_GRACE_MS,
  Unanswered,
} from "../src/hook-unreachable.ts";
import { readRun } from "../src/ledger.ts";
import { permissionChanges } from "../src/permission-changes.ts";
import { compilePolicies } from "../src/yaml.ts";
import { homeAt } from "./run-cli.ts";
import {
  HOOK_DESTINATION,
  writeHookConnection,
} from "./support/hook-connection.ts";

const rule = `- rule: Publish
  tool: outbox
  operation: publish
  resource: { kind: mcp_tool, match: any }
  effect: allow
`;
const budget = (unreachable = "") => `- budget: Shared publishing
  id: daily
  count: { tool: outbox, operation: publish }
  limit: 5
  per: day
  timezone: UTC
  across: environment
${unreachable}`;
const limit = (unreachable = "") => `- run_limit: Two runs
  id: two-runs
  max_active_runs: 2
  across: environment
${unreachable}`;

/** A shared budget and a run limit that both go ahead unanswered. */
const ALLOWED = `- required_engine_version: 10
${rule}${budget("  unreachable: allow\n")}${limit("  unreachable: allow\n")}`;
/** Only the run limit goes ahead unanswered: the budget still blocks. */
const BUDGET_HOLDS = `- required_engine_version: 10
${rule}${budget()}${limit("  unreachable: allow\n")}`;
/** Only the budget goes ahead unanswered: the run limit still blocks. */
const LIMIT_HOLDS = `- required_engine_version: 10
${rule}${budget("  unreachable: allow\n")}${limit()}`;
/** Today's policy: nothing goes ahead unanswered. */
const DEFAULT = `- required_engine_version: 6
${rule}${budget()}${limit()}`;

const compile = (text: string) => {
  const result = compilePolicies([{ name: "rules.yaml", text }]);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.document;
};

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const remove of cleanup.splice(0).reverse()) remove();
});

const call = {
  tool_name: "mcp__outbox__publish",
  tool_input: { message: "hello" },
  session_id: "s1",
};

const clear = {
  agent: "main",
  paused: false,
  workspace: "example",
  environment: "dev",
  project_id: null,
};

/** A control plane that answers, or one that doesn't, as `state.up` says. */
function server(
  state: {
    up: boolean | "timeout" | 503;
    stopped?: boolean;
    /** Only the access check goes unanswered. */
    accessDown?: boolean;
  },
  asked: string[],
  policy: string,
) {
  return vi.fn(async (url: string, init: RequestInit) => {
    asked.push(new URL(url).pathname);
    if (state.up === "timeout")
      return new Promise<Response>((_, reject) =>
        init.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        ),
      );
    if (state.up === 503) return new Response("down", { status: 503 });
    if (!state.up) throw new TypeError("fetch failed");
    if (url.endsWith("/runtime/policy"))
      return Response.json({
        source: {
          text: policy,
          digest: createHash("sha256").update(policy).digest("hex"),
        },
      });
    if (url.includes("/runtime/access") && state.accessDown)
      throw new TypeError("fetch failed");
    if (url.includes("/runtime/access"))
      return Response.json({
        ...clear,
        ...(state.stopped
          ? {
              run_stopped: {
                at: new Date().toISOString(),
                reason: "a person stopped it",
                by: "person",
              },
            }
          : {}),
      });
    const until = new Date(Date.now() + 5_000).toISOString();
    if (url.endsWith("/reserve"))
      return Response.json({
        expires_at: until,
        limits: [
          {
            id: "daily",
            name: "Shared publishing",
            label: "enforced-allowance",
            unit: "calls",
            limit: 5,
            used: 0,
            reserved: 0,
            unknown: 0,
            unread: 0,
            amount: 1,
            state: "ok",
            effect: "deny",
            resets: null,
          },
        ],
      });
    return Response.json({
      claim_id: JSON.parse(init.body as string).claim_id,
      expires_at: until,
      started_at: new Date().toISOString(),
    });
  });
}

/** `policy` is what the lock pins; `local`, what the rule file says now. */
function setup(policy: string, local = policy) {
  const root = mkdtempSync(join(tmpdir(), "nodrail-unreachable-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  cleanup.push(homeAt(root));
  const file = writeHookConnection(root, policy, "on");
  const rules = join(root, "rules.yaml");
  writeFileSync(rules, local);
  writeFileSync(join(root, "detached-sender.test.mjs"), "");
  const document = compile(local);
  const policyDigest = createHash("sha256").update(local).digest("hex");
  const ledger = join(root, "runs");
  const env = {
    NODRAIL_LEDGER: ledger,
    NODRAIL_RUN: "shared",
    HOST_TOKEN: "test-token",
    NODRAIL_URL: HOOK_DESTINATION.url,
  };
  let n = 0;
  const run = async () => {
    n += 1;
    let stdout = "";
    let stderr = "";
    const code = await hookCommand(
      { values: { connect: file }, now: new Date(), paths: [rules] },
      {
        env,
        self: [join(root, "detached-sender.test.mjs")],
        readStdin: async () =>
          JSON.stringify({
            ...call,
            tool_use_id: `t${n}`,
            cwd: root,
            hook_event_name: "PreToolUse",
          }),
        write: (text) => {
          stdout += text;
        },
        writeError: (text) => {
          stderr += text;
        },
      },
      async () => ({ document, policyDigest }),
    );
    return { code, stdout, stderr, denied: stdout.includes('"deny"') };
  };
  const events = () => readRun(ledger, "shared");
  const breaker = reachFile(root, HOOK_DESTINATION.url);
  return { run, events, breaker, root };
}

describe("a connected call the control plane can't answer", () => {
  test.each([
    ["refused", false],
    ["failing with a 5xx", 503],
  ] as const)(
    "goes ahead past entries marked unreachable: allow when the server is %s, recorded in the ledger",
    async (_label, down) => {
      const state: { up: boolean | "timeout" | 503 } = { up: true };
      const asked: string[] = [];
      vi.stubGlobal("fetch", server(state, asked, ALLOWED));
      const { run, events } = setup(ALLOWED);
      expect((await run()).denied).toBe(false);
      state.up = down;
      asked.length = 0;
      expect((await run()).denied).toBe(false);
      // One request got no answer; the breaker kept the rest from asking.
      expect(asked).toEqual(["/api/v1/runtime/policy"]);
      const recorded = events().filter(
        ({ type }) => type === "run.unreachable",
      );
      expect(recorded).toEqual([
        expect.objectContaining({
          type: "run.unreachable",
          tool: "outbox",
          operation: "publish",
          entries: ["two-runs", "daily"],
        }),
      ]);
      // Recorded right before the call's own action.
      const all = events();
      const at = all.findIndex(({ type }) => type === "run.unreachable");
      expect(all[at + 1]).toMatchObject({ type: "action", outcome: "allow" });
    },
  );

  test("goes ahead when only the access check goes unanswered, and the budget doesn't ask", async () => {
    const state: { up: boolean | "timeout" | 503; accessDown?: boolean } = {
      up: true,
    };
    const asked: string[] = [];
    vi.stubGlobal("fetch", server(state, asked, ALLOWED));
    const { run, events } = setup(ALLOWED);
    await run();
    state.accessDown = true;
    asked.length = 0;
    expect((await run()).denied).toBe(false);
    expect(asked).toEqual(["/api/v1/runtime/policy", "/api/v1/runtime/access"]);
    expect(events().filter(({ type }) => type === "run.unreachable")).toEqual([
      expect.objectContaining({ entries: ["two-runs", "daily"] }),
    ]);
  });

  test("goes ahead when the server is black-holed, and the breaker spares the next call the wait", async () => {
    const state: { up: boolean | "timeout" | 503 } = { up: true };
    const asked: string[] = [];
    vi.stubGlobal("fetch", server(state, asked, ALLOWED));
    const { run } = setup(ALLOWED);
    await run();
    state.up = "timeout";
    const slow = performance.now();
    expect((await run()).denied).toBe(false);
    expect(performance.now() - slow).toBeGreaterThanOrEqual(2_900);
    asked.length = 0;
    const fast = performance.now();
    expect((await run()).denied).toBe(false);
    expect(asked).toEqual([]);
    expect(performance.now() - fast).toBeLessThan(1_000);
  }, 15_000);

  test("blocks by default, as it always has, and keeps no breaker", async () => {
    const state: { up: boolean | "timeout" | 503 } = { up: true };
    const asked: string[] = [];
    vi.stubGlobal("fetch", server(state, asked, DEFAULT));
    const { run, breaker } = setup(DEFAULT);
    expect((await run()).denied).toBe(false);
    state.up = false;
    const blocked = await run();
    expect(blocked.denied).toBe(true);
    expect(blocked.stdout).toContain(
      "fresh agent access status is unavailable",
    );
    expect(existsSync(breaker)).toBe(false);
    // Every call asks again: nothing holds the hook from asking.
    asked.length = 0;
    await run();
    expect(asked).toEqual(["/api/v1/runtime/policy", "/api/v1/runtime/access"]);
  });

  test("blocks on a budget that doesn't say unreachable: allow", async () => {
    const state: { up: boolean | "timeout" | 503 } = { up: true };
    vi.stubGlobal("fetch", server(state, [], BUDGET_HOLDS));
    const { run, events } = setup(BUDGET_HOLDS);
    await run();
    state.up = false;
    const blocked = await run();
    expect(blocked.denied).toBe(true);
    expect(blocked.stdout).toContain("Shared budget daily is unmet");
    expect(events().some(({ type }) => type === "run.unreachable")).toBe(false);
  });

  test("blocks on a run limit that doesn't say unreachable: allow", async () => {
    const state: { up: boolean | "timeout" | 503 } = { up: true };
    vi.stubGlobal("fetch", server(state, [], LIMIT_HOLDS));
    const { run } = setup(LIMIT_HOLDS);
    await run();
    state.up = false;
    const blocked = await run();
    expect(blocked.denied).toBe(true);
    expect(blocked.stdout).toContain(
      "run limit two-runs can't be counted without it",
    );
  });

  test("a stopped run stays blocked when the server then can't answer", async () => {
    const state: { up: boolean | "timeout" | 503; stopped?: boolean } = {
      up: true,
    };
    vi.stubGlobal("fetch", server(state, [], ALLOWED));
    const { run } = setup(ALLOWED);
    expect((await run()).denied).toBe(false);
    state.stopped = true;
    expect((await run()).stdout).toContain("a person stopped it");
    state.up = false;
    const blocked = await run();
    expect(blocked.denied).toBe(true);
    expect(blocked.stdout).toContain("wasn't confirmed in the last 30 seconds");
  });

  test("without an answer in the grace, a stop or pause can't be ruled out: blocked", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const state: { up: boolean | "timeout" | 503 } = { up: true };
    vi.stubGlobal("fetch", server(state, [], ALLOWED));
    const { run } = setup(ALLOWED);
    await run();
    state.up = false;
    vi.setSystemTime(Date.now() + STOP_GRACE_MS + 1_000);
    const blocked = await run();
    expect(blocked.denied).toBe(true);
    expect(blocked.stdout).toContain("wasn't confirmed in the last 30 seconds");
  });

  test("a client error is an answer: blocked, and the breaker stays closed", async () => {
    const state: { up: boolean | "timeout" | 503 } = { up: true };
    vi.stubGlobal("fetch", server(state, [], ALLOWED));
    const { run, breaker } = setup(ALLOWED);
    await run();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("no", { status: 401 })),
    );
    expect((await run()).denied).toBe(true);
    const kept = JSON.parse(readFileSync(breaker, "utf8"));
    expect(kept.until).toBeUndefined();
  });
});

describe("the lock pins unreachable", () => {
  test.each([
    ["with the pinned policy cached", true],
    ["with nothing cached", false],
  ])(
    "an edit that marks an entry allow without a new lock changes nothing, %s",
    async (_label, cached) => {
      const state: { up: boolean | "timeout" | 503 } = { up: true };
      vi.stubGlobal("fetch", server(state, [], DEFAULT));
      // The lock pins DEFAULT; an agent wrote ALLOWED into the rule file.
      const { run, events } = setup(DEFAULT, ALLOWED);
      if (cached) expect((await run()).denied).toBe(false);
      state.up = false;
      const blocked = await run();
      expect(blocked.denied).toBe(true);
      expect(events().some(({ type }) => type === "run.unreachable")).toBe(
        false,
      );
    },
  );
});

describe("the breaker", () => {
  const home = () => {
    const root = mkdtempSync(join(tmpdir(), "nodrail-breaker-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    return root;
  };
  const document = compile(ALLOWED);

  test("opens after one unanswered request and closes after its time", async () => {
    let now = 1_000_000;
    const reach = reachOf(document, { home: home(), url: "x" }, () => now)!;
    const send = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(ask(reach, send)).rejects.toBeInstanceOf(Unanswered);
    await expect(ask(reach, send)).rejects.toBeInstanceOf(Unanswered);
    expect(send).toHaveBeenCalledTimes(1);
    now += BREAKER_MS + 1;
    expect(reach.open()).toBe(false);
    await expect(
      ask(reach, async () => Response.json({})),
    ).resolves.toBeTruthy();
  });

  test("closes after one answer", async () => {
    const reach = reachOf(document, { home: home(), url: "x" })!;
    reach.unanswered();
    expect(reach.open()).toBe(true);
    reach.answered();
    expect(reach.open()).toBe(false);
  });

  test("a forged or stale file can't hold the hook open", () => {
    const root = home();
    const now = 5_000_000;
    const reach = reachOf(document, { home: root, url: "x" }, () => now)!;
    const ref = reachRef("run", "main");
    reach.told(ref, true);
    const file = reachFile(root, "x");
    // Unanswered "until" an hour from now, cleared a minute ahead: neither counts.
    writeFileSync(
      file,
      JSON.stringify({
        until: now + 3_600_000,
        clear: { [ref]: now + 60_000 },
      }),
    );
    expect(reach.open()).toBe(false);
    expect(reach.recentlyClear(ref)).toBe(false);
  });

  test("only a policy with an entry marked unreachable: allow keeps one", () => {
    expect(reachOf(compile(DEFAULT), { home: home(), url: "x" })).toBeNull();
    expect(reachOf(document, null)).toBeNull();
  });
});

describe("unreachable in rule files", () => {
  test("needs engine level 10, so older engines refuse the file", () => {
    const result = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 9\n${rule}${budget("  unreachable: allow\n")}`,
      },
    ]);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain(
      "unreachable needs required_engine_version: 10",
    );
    const limited = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 9\n${limit("  unreachable: allow\n")}`,
      },
    ]);
    expect(JSON.stringify(limited)).toContain(
      "unreachable needs required_engine_version: 10",
    );
  });

  test("is only for a budget the control plane counts", () => {
    const result = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 10
- budget: Per run
  id: per-run
  count: { tool: outbox, operation: publish }
  limit: 5
  per: run
  unreachable: allow
`,
      },
    ]);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain(
      "unreachable: allow is for a budget the control plane counts",
    );
  });

  test("deny is the default: it compiles to what leaving it out does", () => {
    const left = compile(
      `- required_engine_version: 10\n${rule}${budget()}${limit()}`,
    );
    const said = compile(
      `- required_engine_version: 10\n${rule}${budget("  unreachable: deny\n")}${limit("  unreachable: deny\n")}`,
    );
    expect(said).toEqual(left);
  });

  test("a policy can't mark a path lock, a stop or a pause", () => {
    const result = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 10
- path_lock: Migrations
  exclusive_paths: [db/**]
  unreachable: allow
`,
      },
    ]);
    expect(result.ok).toBe(false);
  });

  test("a budget that goes ahead unanswered is a permission change that loosens", () => {
    const before = compile(`- required_engine_version: 10\n${rule}${budget()}`);
    const after = compile(
      `- required_engine_version: 10\n${rule}${budget("  unreachable: allow\n")}`,
    );
    expect(permissionChanges(before, after)).toEqual([
      expect.objectContaining({
        entry: "budget",
        id: "daily",
        impact: "loosened",
        warning: true,
        summary: expect.stringContaining("unreachable deny → allow"),
      }),
    ]);
  });
});
