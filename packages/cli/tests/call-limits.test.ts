// Run limits that count calls (engine level 12) in the CLI: counted by the
// hook on this machine, so apply installs the outcome and turn hooks that
// give a call's place back, a connected project can't use one yet, Codex
// is said to keep a failed call's place, and no control plane is given one
// it doesn't count.
import { describe, expect, test } from "vitest";
import { COORDINATION_NEEDS_CONNECTION } from "@nodrail/sdk";
import {
  accountablePlan,
  effectiveDocument,
} from "../src/setup/accountable.ts";
import { unservedFeature } from "../src/setup/connect-features.ts";
import { codexCallNotes } from "../src/setup/host-losses.ts";
import { locked, RESOURCES } from "./support/setup-project.ts";

const HEAVY = `- required_engine_version: 12
- rule: Run commands
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- run_limit: Two heavy suites at a time
  id: heavy
  max_active_runs: 2
  count: calls
  command: { prefix: ./heavy.sh }
`;

describe("a run limit that counts calls", () => {
  test("applies locally with the outcome and turn hooks that give a place back, and locks engine 12", async () => {
    const p = await locked({ ...RESOURCES, "policies/base.yaml": HEAVY });
    const plan = await p.run("plan");
    expect(plan.out).not.toContain(COORDINATION_NEEDS_CONNECTION);
    expect((await p.run("apply", "--yes")).code).toBe(0);
    const settings = JSON.parse(p.read(".claude/settings.json")) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    for (const event of [
      "PostToolUse",
      "PostToolUseFailure",
      "Stop",
      "SessionEnd",
    ])
      expect(
        settings.hooks[event]?.some(({ hooks }) =>
          hooks.some(({ command }) => command.includes("policy hook")),
        ),
        event,
      ).toBe(true);
    expect(p.read("nodrail.lock.yaml")).toMatch(/engine: 12\b/);
  });

  test("a connected project can't use one yet; on this machine it is no problem", () => {
    const problems = (connected?: "cloud" | "local") =>
      accountablePlan({
        effective: HEAVY,
        guard: { active: true, detail: "" },
        cloud: false,
        connected,
      }).problems;
    expect(problems()).toEqual([]);
    expect(problems("local")).toEqual([]);
    expect(problems("cloud")).toEqual([
      "Run limit heavy counts calls, which only a hook without a control plane counts; a project connected with decide: cloud can't use it yet.",
    ]);
  });

  test("Codex is said to keep a failed call's place", () => {
    expect(codexCallNotes(effectiveDocument(HEAVY))).toEqual([
      "Run limit heavy counts calls, and Codex doesn't report a failed call: one that fails keeps its place until its turn ends or for 10 minutes.",
    ]);
  });

  test("no control plane is given one it doesn't count", async () => {
    const said = await unservedFeature(HEAVY, async () => ({
      features: ["gate.query"],
    }));
    expect(said).toContain("limit.calls");
    expect(
      await unservedFeature(HEAVY, async () => ({ features: ["limit.calls"] })),
    ).toBeNull();
  });
});
