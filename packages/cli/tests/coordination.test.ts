// Run limits and path locks (engine level 6) in the CLI: plan refuses to
// activate them without a control-plane connection (except limits the hook
// counts itself, per key or brief field across the project, and those that
// only warn); apply installs their session and outcome hooks.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { COORDINATION_NEEDS_CONNECTION } from "@nodrail/sdk";
import { nodrailDirectory } from "@nodrail/sdk/ledger";
import { admitLeases } from "../../sdk/src/lease-store.ts";
import {
  accountablePlan,
  effectiveDocument,
} from "../src/setup/accountable.ts";
import { uncountedDispatches } from "../src/setup/host-losses.ts";
import { claudeSteps } from "../src/setup/claude-settings.ts";
import type { Runtime } from "../src/setup/state.ts";
import { missingHooks } from "../src/setup/hook-drift.ts";
import { codexTools, locked, RESOURCES } from "./support/setup-project.ts";
import { projectFolder } from "./support/project-folder.ts";

const COORDINATED = `- required_engine_version: 6
- rule: Edit
  tool: files
  operation: file.edit
  resource: { kind: file, match: any }
  effect: allow
- run_limit: Two runs at a time
  id: two-runs
  max_active_runs: 2
- path_lock: Migrations
  id: migrations
  exclusive_paths: ["db/migrations/**"]
`;

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const remove of cleanup.splice(0)) remove();
});

describe("run limits and path locks", () => {
  test("lease recovery requires confirmation and only releases the named session", async () => {
    const p = projectFolder();
    cleanup.push(() => {
      rmSync(p.cwd, { recursive: true, force: true });
      rmSync(p.home, { recursive: true, force: true });
    });
    execFileSync("git", ["init", "--quiet"], { cwd: p.cwd });
    const directory = nodrailDirectory(p.cwd);
    for (const id of ["one", "two"])
      expect(
        admitLeases(directory, {
          session: id,
          run: `acme/app/${id}`,
          now: new Date(),
          claims: [
            {
              limit: { id: "parallel", max: 2, count: "dispatches" },
              value: "1234",
              call: id,
            },
          ],
          counted: [],
        }).full,
      ).toEqual([]);

    expect((await p.run("leases", "release", "one")).code).toBe(2);
    const release = async (id: string) => {
      const result = await p.run(
        "leases",
        "release",
        id,
        "--confirm-ended",
        "--json",
      );
      expect(result.code, result.err).toBe(0);
      return JSON.parse(result.out) as { released: number };
    };
    expect(await release("one")).toEqual({ released: 1 });
    expect(await release("one")).toEqual({ released: 0 });
    // The short ref a refusal and `leases list` show releases it too.
    const listed = await p.run("leases", "list", "--json");
    expect(listed.code, listed.err).toBe(0);
    const { leases } = JSON.parse(listed.out) as {
      leases: { session: string; limit: string; expired: boolean }[];
    };
    const ref = createHash("sha256").update("two").digest("hex").slice(0, 12);
    expect(leases).toMatchObject([
      { session: ref, holds: "dispatch", limit: "parallel", expired: false },
    ]);
    const shown = await p.run("leases", "list");
    expect(shown.out).toContain(`${ref} `);
    expect(await release(ref)).toEqual({ released: 1 });
    expect((await p.run("leases", "list")).out).toContain(
      "No run limit leases are held in this clone.",
    );
  });

  test("plan refuses them locally, and apply writes nothing", async () => {
    const p = await locked({ ...RESOURCES, "policies/base.yaml": COORDINATED });
    // The lock asks for engine level 6, so an older nodrail refuses it.
    expect(p.read("nodrail.lock.yaml")).toContain("\nengine: 6\n");
    const needs = `${COORDINATION_NEEDS_CONNECTION}; the hook would deny`;
    const plan = await p.run("plan");
    const apply = await p.run("apply", "--yes");
    expect({
      plan: plan.code,
      apply: apply.code,
      settings: existsSync(join(p.cwd, ".claude/settings.json")),
    }).toEqual({ plan: 1, apply: 1, settings: false });
    for (const problem of [
      `Run limit two-runs: ${needs} every call.`,
      `Path lock migrations: ${needs} every change to its paths.`,
    ])
      expect(plan.out).toContain(problem);
  });

  test("a local project gets no session heartbeat hooks", async () => {
    const p = await locked();
    // Without level 6 syntax the lock says 5, as it did before level 6.
    expect(p.read("nodrail.lock.yaml")).toContain("\nengine: 5\n");
    expect((await p.run("apply", "--yes")).code).toBe(0);
    const settings = JSON.parse(p.read(".claude/settings.json")) as {
      hooks: Record<string, unknown>;
    };
    for (const event of [
      "UserPromptSubmit",
      "Notification",
      "Stop",
      "SessionEnd",
    ])
      expect(settings.hooks[event], event).toBeUndefined();
  });

  test("a limit per key, or one that only warns, applies locally, with the session hooks it keeps leases by", async () => {
    const p = await locked({
      ...RESOURCES,
      "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}keys:
  issue:
    from: [env:NODRAIL_ISSUE]
`,
      "policies/base.yaml": `- required_engine_version: 6
- rule: Edit
  tool: files
  operation: file.edit
  resource: { kind: file, match: any }
  effect: allow
- run_limit: One session per issue
  id: solo
  max_active_runs: 1
  per: key.issue
- run_limit: Watch the project
  id: watched
  max_active_runs: 3
  mode: warn
`,
    });
    const plan = await p.run("plan");
    expect(plan.out).not.toContain(COORDINATION_NEEDS_CONNECTION);
    expect((await p.run("apply", "--yes")).code).toBe(0);
    const settings = JSON.parse(p.read(".claude/settings.json")) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    for (const event of [
      "SessionStart",
      "UserPromptSubmit",
      "Notification",
      "Stop",
      "SessionEnd",
    ])
      expect(
        settings.hooks[event]?.some(({ hooks }) =>
          hooks.some(({ command }) => command.includes("policy hook")),
        ),
        event,
      ).toBe(true);
    // The drift check wants them all: one taken out is told.
    const ours = Object.keys(settings.hooks).map((event) => ({
      event,
      matcher: "*",
    }));
    expect(missingHooks(p.cwd, ours)).toEqual([]);
    expect(
      missingHooks(
        p.cwd,
        ours.filter(({ event }) => event !== "SessionEnd"),
      ),
    ).toEqual([["SessionEnd", "is gone"]]);
  });

  test("a local limit per brief field installs outcome and SessionEnd hooks", async () => {
    const p = await locked({
      ...RESOURCES,
      "policies/base.yaml": `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- run_limit: One dispatch per customer
  id: one-per-customer
  max_active_runs: 1
  across: project
  per: brief.customer_ref
  missing: deny
`,
    });
    expect((await p.run("plan")).out).not.toContain(
      COORDINATION_NEEDS_CONNECTION,
    );
    expect((await p.run("apply", "--yes")).code).toBe(0);
    const settings = JSON.parse(p.read(".claude/settings.json")) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    for (const event of ["PostToolUse", "PostToolUseFailure", "SessionEnd"])
      expect(
        settings.hooks[event]?.some(({ hooks }) =>
          hooks.some(({ command }) => command.includes("policy hook")),
        ),
        event,
      ).toBe(true);
  });

  test("plan names a limit per brief field that would deny where it can't be counted", () => {
    const grouped = (fields = "") => `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- run_limit: One dispatch per customer
  id: one-per-customer
  max_active_runs: 1
  per: brief.customer_ref
  missing: deny
${fields}`;
    const problems = (
      effective: string,
      where: { connected?: "cloud" | "local"; host?: Runtime } = {},
    ) =>
      accountablePlan({
        effective,
        guard: { active: true, detail: "" },
        cloud: false,
        ...where,
      }).problems;
    expect(problems(grouped(), { host: "claude-code" })).toEqual([]);
    expect(problems(grouped(), { connected: "local" })).toEqual([]);
    // The control plane counts them, across the project or the environment.
    expect(problems(grouped(), { connected: "cloud" })).toEqual([]);
    expect(
      problems(grouped("  across: environment\n"), { connected: "cloud" }),
    ).toEqual([]);
    // Codex can't count dispatches: there the limit only warns, and the
    // same policy keeps denying on Claude Code.
    expect(problems(grouped(), { host: "codex" })).toEqual([]);
    const mixed: Runtime[] = ["claude-code", "codex"];
    const said = (host: Runtime, runtimes = mixed, fields = "") =>
      uncountedDispatches(effectiveDocument(grouped(fields)), host, runtimes);
    expect(said("codex")).toEqual({
      notes: [
        "Run limit one-per-customer counts dispatches, and Codex doesn't report when a dispatch ends: here it only warns at each dispatch and counts none. Claude Code enforces it.",
      ],
      problems: [],
    });
    expect(said("claude-code")).toEqual({ notes: [], problems: [] });
    expect(said("codex", mixed, "  mode: warn\n")).toEqual({
      notes: [],
      problems: [],
    });
    // With no runtime that counts dispatches, the deny would deny nothing.
    for (const [only, named] of [
      [["codex"], "Codex"],
      [["copilot"], "Copilot"],
      [["codex", "copilot"], "Codex and Copilot"],
    ] as const)
      expect(said(only[0], [...only])).toEqual({
        notes: [],
        problems: [
          `Run limit one-per-customer counts dispatches, and no runtime of this project reports when a dispatch ends: on ${named} it would only warn. Set mode: warn, count sessions, or add a runtime that counts dispatches (Claude Code).`,
        ],
      });
    expect(said("codex", ["codex"], "  mode: warn\n").problems).toEqual([]);
    // On this machine only a project's dispatches are counted.
    expect(problems(grouped("  across: environment\n"))).toEqual([
      `Run limit one-per-customer: ${COORDINATION_NEEDS_CONNECTION}; the hook would deny every dispatch.`,
    ]);
    // A limit that only warns denies nothing, wherever it is.
    for (const where of [
      { connected: "cloud" as const },
      { host: "copilot" as const },
    ])
      expect(problems(grouped("  mode: warn\n"), where)).toEqual([]);
  });

  test("plan refuses a dispatch limit no runtime counts, and names who enforces it", async () => {
    const policy = `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      publisher: { brief: work-brief }
- run_limit: One dispatch per customer
  id: one-per-customer
  max_active_runs: 1
  per: brief.customer_ref
  missing: deny
`;
    const planned = async (runtimes: string) => {
      const p = await locked(
        {
          ...RESOURCES,
          "policies/base.yaml": policy,
          "nodrail.yaml": RESOURCES["nodrail.yaml"].replace(
            "runtime: claude-code",
            `runtimes: [${runtimes}]`,
          ),
        },
        codexTools(),
      );
      cleanup.push(() => {
        rmSync(p.cwd, { recursive: true, force: true });
        rmSync(p.home, { recursive: true, force: true });
      });
      return p.run("plan", "--runtime", "codex");
    };
    const only = await planned("codex");
    expect(only.code).toBe(1);
    expect(only.out).toContain(
      "Run limit one-per-customer counts dispatches, and no runtime of this project reports when a dispatch ends: on Codex it would only warn.",
    );
    const mixed = await planned("claude-code, codex");
    expect(mixed.out).toContain(
      "Run limit one-per-customer counts dispatches, and Codex doesn't report when a dispatch ends: here it only warns at each dispatch and counts none. Claude Code enforces it.",
    );
    expect(mixed.out).not.toContain("no runtime of this project");
  });

  test("a connected project's limit per key needs the key shared with the control plane", () => {
    const perKey = (share: string, fields = "") => `- required_engine_version: 6
- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE]${share} }
- run_limit: One session per issue
  id: solo
  max_active_runs: 1
  per: key.issue
${fields}`;
    const problems = (effective: string, connected?: "cloud" | "local") =>
      accountablePlan({
        effective,
        guard: { active: true, detail: "" },
        cloud: false,
        connected,
      }).problems;
    const unshared =
      "Run limit solo counts per key issue, which stays on this machine, so the control plane never sees its values. Declare it with share: cloud under keys:, or use mode: warn.";
    expect(problems(perKey(""), "cloud")).toEqual([unshared]);
    expect(problems(perKey(", share: local"), "cloud")).toEqual([unshared]);
    expect(problems(perKey(", share: cloud"), "cloud")).toEqual([]);
    // On this machine the hook keeps the leases itself; a warning denies nothing.
    expect(problems(perKey(""))).toEqual([]);
    expect(problems(perKey(""), "local")).toEqual([]);
    expect(problems(perKey("", "  mode: warn\n"), "cloud")).toEqual([]);
  });

  test("the session hook sits next to the observation at start, and both are ours to take out", () => {
    const hook = (command: string) => ({
      hooks: [{ type: "command" as const, command }],
    });
    const policy = `nodrail policy hook "$CLAUDE_PROJECT_DIR/.nodrail/effective.yaml" --agent lead`;
    const observe = `nodrail observe "$CLAUDE_PROJECT_DIR" --detach`;
    const want = {
      agent: "lead",
      hook: { matcher: "*", ...hook(policy) },
      mcpServers: {},
      plugins: { marketplaces: {}, enabled: {} },
      observe: hook(observe),
      steps: null,
      settle: null,
      start: null,
      telemetry: null,
      session: hook(policy),
    };
    const root = mkdtempSync(join(tmpdir(), "nodrail-session-hooks-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const [settings] = claudeSteps(root, undefined, want);
    const hooks = (settings!.value as { hooks: Record<string, unknown> }).hooks;
    expect(hooks.SessionStart).toEqual([hook(observe), hook(policy)]);
    // A prompt, a notice and a stop are heartbeats too: a session that only
    // talks stays active, and is seen idle.
    for (const event of [
      "UserPromptSubmit",
      "Notification",
      "Stop",
      "SessionEnd",
    ])
      expect(hooks[event], event).toEqual([hook(policy)]);
    const [again] = claudeSteps(root, undefined, { ...want, session: null });
    const kept = (again!.value as { hooks: Record<string, unknown> }).hooks;
    expect(kept.SessionStart).toEqual([hook(observe)]);
    for (const event of [
      "UserPromptSubmit",
      "Notification",
      "Stop",
      "SessionEnd",
    ])
      expect(kept[event], event).toBeUndefined();
  });
});
