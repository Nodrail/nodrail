// Stability tiers in plan output: the preview objects a project uses, and
// its host when that hook is preview; rules, receipt gates, the lock,
// plan/apply/destroy and the Claude Code hook are stable and never listed.
import { describe, expect, test } from "vitest";
import { codexTools, locked, RESOURCES } from "./support/setup-project.ts";

const noteOf = (out: string) =>
  out.split("\n").find((line) => line.includes("Preview, and may change"));

describe("plan names what is preview", () => {
  test("a Claude Code team: its agents, team and skill, nothing stable", async () => {
    const p = await locked();
    const { code, out } = await p.run("plan");
    expect(code).toBe(0);
    const note = noteOf(out)!;
    expect(note).toContain(": Agent, Team, Skill.");
    expect(note).toContain(
      "Stable: rules, receipt gates, the lock, plan, apply and destroy, and the Claude Code hook.",
    );
    expect(note).not.toContain("hook,");
  });

  test("budgets, run limits and connect are listed when used", async () => {
    const p = await locked({
      ...RESOURCES,
      "policies/limits.yaml": `- required_engine_version: 6
- budget: Builder step
  step_agent: lead
  per: step
  tool_calls: 60
- run_limit: One session per issue
  id: solo
  max_active_runs: 1
  per: key.issue
`,
      "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}  - ./policies/limits.yaml
keys:
  issue:
    from: [env:NODRAIL_ISSUE]
connect:
  decide: local
  enforce: watch
`,
    });
    const { out } = await p.run("plan");
    const note = noteOf(out) ?? out;
    for (const name of ["Budget", "Run limit", "Key", "Connect"])
      expect(note).toContain(name);
  });

  test("Codex's hook is preview", async () => {
    const p = await locked(
      {
        ...RESOURCES,
        "nodrail.yaml": RESOURCES["nodrail.yaml"].replace(
          "runtime: claude-code",
          "runtime: codex",
        ),
      },
      codexTools(),
    );
    const { out } = await p.run("plan");
    expect(noteOf(out)).toContain(": the Codex hook, Agent, Team, Skill.");
  });
});
