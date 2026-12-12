// Audit mode with no server (`connect: { decide: local, enforce: watch }`):
// brought to a repository that already has host setup, then read back.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { auditOf, auditText } from "../src/commands/audit.ts";
import { projectFolder } from "./support/project-folder.ts";
import { locked, RESOURCES, tools } from "./support/setup-project.ts";

const EXISTING = {
  ".claude/settings.json": JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: "./scripts/lint-hook.sh" }],
        },
      ],
    },
  }),
  ".mcp.json": JSON.stringify({ mcpServers: { docs: { command: "docs" } } }),
};

function repo(files: Record<string, string> = EXISTING) {
  const p = projectFolder(files, { PATH: tools() });
  execFileSync("git", ["init", "-q"], { cwd: p.cwd });
  return p;
}

type Repo = ReturnType<typeof repo>;

const hook = (p: Repo, command: string) =>
  p.runWith(
    {
      stdin: JSON.stringify({
        hook_event_name: "PreToolUse",
        session_id: "audit-session",
        tool_use_id: `t-${Math.random()}`,
        cwd: p.cwd,
        tool_name: "Bash",
        tool_input: { command },
      }),
      self: ["--eval", ""],
    },
    "policy",
    "hook",
    join(p.cwd, ".nodrail/effective.yaml"),
    "--protect-list",
    join(p.cwd, ".nodrail/protected.txt"),
    "--connect",
    join(p.cwd, ".nodrail/connect.json"),
  );

async function watched() {
  const p = repo();
  for (const args of [
    ["import", "--watch", "--yes"],
    ["add", "@nodrail/read-only"],
    ["apply", "--yes"],
  ]) {
    const result = await p.run(...args);
    expect(result.code, `${args.join(" ")}: ${result.out}${result.err}`).toBe(
      0,
    );
  }
  return p;
}

describe("audit mode on an existing repository, with no server", () => {
  test("plan says audit mode is there, with the commands, where host setup is", async () => {
    const result = await repo().run("plan");
    expect(result.code).toBe(1);
    expect(result.err).toContain(
      "This repository already has Claude Code setup, so audit mode is available with no server: run nodrail import --watch --yes, nodrail add @nodrail/read-only (or your rules file), nodrail apply.",
    );
    // Hooks and plugins alone are host setup too.
    const hooksOnly = await repo({
      ".claude/settings.json": EXISTING[".claude/settings.json"],
    }).run("plan");
    expect(hooksOnly.err).toContain("audit mode is available");
    const bare = await repo({}).run("plan");
    expect(bare.err).toBe("nodrail: No nodrail.yaml here.");
  });

  test.each([
    { hosts: "runtime: claude-code", asked: [], flag: "" },
    {
      hosts: "runtimes: [claude-code, codex]",
      asked: ["--runtime", "claude-code"],
      flag: " --runtime claude-code",
    },
  ])(
    "plan's hint is a command that works with $hosts",
    async ({ hosts, asked, flag }) => {
      const p = await locked({
        ...RESOURCES,
        "nodrail.yaml": RESOURCES["nodrail.yaml"].replace(
          "runtime: claude-code",
          hosts,
        ),
      });
      const { notes } = JSON.parse(
        (await p.run("plan", "--json", ...asked)).out,
      );
      const hint = /Audit mode is available: nodrail (.+) records what/.exec(
        notes.join("\n"),
      )?.[1];
      expect(hint).toBe(`connect --local --watch${flag}`);
      const connected = await p.run(...hint!.split(" "));
      expect(connected.code, connected.err).toBe(0);
      expect(parse(p.read("nodrail.yaml")).connect).toEqual({
        decide: "local",
        enforce: "watch",
      });
    },
  );

  test("import --watch takes a repository with no agents, and connects it locally in watch mode", async () => {
    const p = await watched();
    const manifest = parse(p.read("nodrail.yaml"));
    expect(manifest.connect).toEqual({ decide: "local", enforce: "watch" });
    expect(p.read("agents/agents.yaml")).toContain("members: []");
    expect(JSON.parse(p.read(".nodrail/connect.json"))).toEqual({
      decide: "local",
      enforce: "watch",
    });
    // The repository's own hook stays, beside Nodrail's.
    expect(p.read(".claude/settings.json")).toContain("./scripts/lint-hook.sh");
  });

  test("a call the policy would deny goes ahead, and runs audit and plan count it", async () => {
    const p = await watched();
    const push = await hook(p, "git push origin main");
    expect(push).toMatchObject({ code: 0, out: "" });
    await hook(p, "git push origin main");
    const audit = await p.run("runs", "audit", "--json");
    expect(audit.code).toBe(0);
    const answer = JSON.parse(audit.out);
    expect(answer).toMatchObject({ source: "local", since: "7d", total: 2 });
    expect(answer.groups).toHaveLength(1);
    expect(answer.groups[0]).toMatchObject({
      calls: 2,
      agents: [expect.any(String)],
      operations: ["shell command.run"],
      what: [{ call: "git push", calls: 2 }],
    });
    const text = await p.run("runs", "audit");
    expect(text.out).toContain("2 calls would have been denied");
    expect(text.out).toContain("git push ×2");
    const plan = await p.run("plan", "--json");
    expect(JSON.parse(plan.out).audit).toEqual({ since: "7d", would_deny: 2 });
    expect((await p.run("plan")).out).toContain(
      "Audit: 2 calls would have been denied in the last 7 days",
    );
  });

  test("a gate is audited once, by the id it was declared with", async () => {
    const p = await locked({
      ...RESOURCES,
      "policies/base.yaml": `- required_engine_version: 3
- gate: Review first
  command: { prefix: git commit }
  requires:
    - { agent: reviewer, verdict: ship }
  otherwise: deny
`,
      "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}connect: { decide: local, enforce: watch }\n`,
    });
    execFileSync("git", ["init", "-q"], { cwd: p.cwd });
    const applied = await p.run("apply", "--yes");
    expect(applied.code, applied.out + applied.err).toBe(0);
    // It compiles to two: the command alone, and with arguments.
    await hook(p, "git commit");
    await hook(p, "git commit -m x");
    const { groups } = JSON.parse((await p.run("runs", "audit", "--json")).out);
    expect(groups).toMatchObject([
      { rule: "review-first", reason: "gate", calls: 2 },
    ]);
    const text = (await p.run("runs", "audit")).out;
    expect(text).toMatch(/review-first +gate +2 /);
    expect(text).not.toContain("-args");
  });

  test("a full run limit goes ahead, named by runs audit and counted by plan, and no argument's value is shown", async () => {
    const secret = "hunter2-correct-horse";
    const p = await locked({
      ...RESOURCES,
      "policies/base.yaml": `- required_engine_version: 12
- rule: Anything in the shell
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- run_limit: One suite at a time
  id: one-suite
  max_active_runs: 1
  count: calls
  wait: 3
  command: { prefix: ./suite.sh }
`,
      "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}connect: { decide: local, enforce: watch }\n`,
    });
    execFileSync("git", ["init", "-q"], { cwd: p.cwd });
    const applied = await p.run("apply", "--yes");
    expect(applied.code, applied.out + applied.err).toBe(0);
    for (const run of [1, 2, 3])
      expect(
        await hook(p, `./suite.sh ${secret} --shard ${run}`),
      ).toMatchObject({ code: 0, out: "" });
    const json = (await p.run("runs", "audit", "--json")).out;
    expect(JSON.parse(json).groups).toMatchObject([
      {
        rule: "one-suite",
        reason: "limit",
        calls: 2,
        what: [{ call: "./suite.sh", calls: 2 }],
      },
    ]);
    const text = (await p.run("runs", "audit")).out;
    expect(text).toContain("./suite.sh ×2");
    expect(json + text).not.toContain(secret);
    expect(JSON.parse((await p.run("plan", "--json")).out).audit).toEqual({
      since: "7d",
      would_deny: 2,
    });
  });

  test("records from before calls were named still list, by tool and operation", () => {
    const old = {
      type: "run.watched",
      step: null,
      agent: "main",
      at: new Date().toISOString(),
      tool: "shell",
      operation: "command.run",
      outcome: "deny",
      rule: "no-push",
      reason: "rule",
    } as const;
    const named = { ...old, call: "git push" };
    const audit = auditOf(
      [{ run: "r1", events: [old, named, named] }] as never,
      "7d",
      new Date(),
    );
    expect(audit.groups).toMatchObject([
      {
        rule: "no-push",
        calls: 3,
        what: [
          { call: "git push", calls: 2 },
          { call: "shell command.run", calls: 1 },
        ],
      },
    ]);
    expect(auditText(audit)).toMatch(
      /no-push +rule +3 +main +git push ×2\n +shell command\.run ×1/,
    );
  });

  test("the setup guard still denies in watch mode", async () => {
    const p = await watched();
    const result = await p.runWith(
      {
        stdin: JSON.stringify({
          hook_event_name: "PreToolUse",
          session_id: "audit-session",
          tool_use_id: "t-guard",
          cwd: p.cwd,
          tool_name: "Write",
          tool_input: {
            file_path: join(p.cwd, ".nodrail/connect.json"),
            content: '{"decide":"local","enforce":"watch"}',
          },
        }),
        self: ["--eval", ""],
      },
      "policy",
      "hook",
      join(p.cwd, ".nodrail/effective.yaml"),
      "--protect-list",
      join(p.cwd, ".nodrail/protected.txt"),
      "--connect",
      join(p.cwd, ".nodrail/connect.json"),
    );
    expect(result.out).toContain('"permissionDecision":"deny"');
  });

  test("plan --require-active still fails on a watched project", async () => {
    const p = await watched();
    const result = await p.run("plan", "--require-active");
    expect(result.code).toBe(1);
    expect(result.err).toContain("watch mode");
  });

  test("runs audit with nothing recorded says how audit mode is turned on", async () => {
    const result = await repo({}).run("runs", "audit");
    expect(result.code).toBe(0);
    expect(result.out).toContain("connect: { decide: local, enforce: watch }");
    expect((await repo({}).run("runs", "audit", "--since", "1y")).code).toBe(2);
    expect((await repo({}).run("runs", "audit", "--agent", "x")).err).toContain(
      "doesn't take --agent",
    );
  });
});

describe("nodrail connect --local", () => {
  async function project() {
    const p = repo();
    expect((await p.run("import", "--yes", "--watch")).code).toBe(0);
    expect((await p.run("add", "@nodrail/read-only")).code).toBe(0);
    return p;
  }

  test("--watch and back: writes connect: and locks it", async () => {
    const p = await project();
    const on = await p.run("connect", "--local");
    expect(on.code, on.err).toBe(0);
    expect(parse(p.read("nodrail.yaml")).connect).toEqual({
      decide: "local",
      enforce: "on",
    });
    expect(p.read("nodrail.lock.yaml")).toBeTruthy();
    const watch = await p.run("connect", "--local", "--watch");
    expect(watch.code, watch.err).toBe(0);
    expect(watch.out).toContain("audit mode (enforce: watch)");
    expect(parse(p.read("nodrail.yaml")).connect.enforce).toBe("watch");
  });

  test("takes no URL, workspace or environment", async () => {
    const p = await project();
    const result = await p.run("connect", "--local", "https://nodrail.example");
    expect(result.code).toBe(2);
    expect(result.err).toContain("--local connects to no control plane");
  });
});

test("a watched call a later nodrail recorded is listed, whatever its reason", async () => {
  const p = repo();
  const ledger = join(p.cwd, ".git", "nodrail", "runs");
  const at = new Date().toISOString();
  const call = {
    step: null,
    agent: "main",
    at,
    tool: "shell",
    operation: "command.run",
  };
  mkdirSync(ledger, { recursive: true });
  writeFileSync(
    join(ledger, "later.jsonl"),
    [
      {
        type: "run.watched",
        ...call,
        outcome: "deny",
        rule: "tides",
        reason: "moon_phase",
        call: "git push",
        phase: "full",
      },
      { type: "run.unreachable", ...call, entries: ["heavy"], phase: "full" },
    ]
      .map((event) => `${JSON.stringify({ run: "later", event })}\n`)
      .join(""),
  );
  const text = await p.run("runs", "audit");
  expect(text.code, text.err).toBe(0);
  expect(text.out).toMatch(/tides +moon_phase +1 +main +git push ×1/);
  expect(text.out).not.toContain("Skipped");
  const { groups, unreachable, notes } = JSON.parse(
    (await p.run("runs", "audit", "--json")).out,
  );
  expect(groups).toMatchObject([{ rule: "tides", reason: "moon_phase" }]);
  expect(unreachable.total).toBe(1);
  expect(notes).toEqual([]);
});
