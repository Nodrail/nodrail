// An Agent's maxTurns: written where the host can limit turns, and said
// plainly where it can't.
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import {
  codexTools,
  copilotTools,
  fileOf,
  planFor,
  project,
  RESOURCES,
} from "./support/setup-project.ts";

const LIMITED = {
  ...RESOURCES,
  "nodrail.yaml": RESOURCES["nodrail.yaml"].replace(
    "runtime: claude-code",
    "runtimes: [claude-code, codex, copilot]",
  ),
  "resources/agents.yaml": RESOURCES["resources/agents.yaml"].replace(
    "  skills: [../skills/release-notes]",
    "  skills: [../skills/release-notes]\n  maxTurns: 25",
  ),
};

const front = (text: string) =>
  parse(text.split("---\n")[1]!.replace(/^#.*\n/, "")) as Record<
    string,
    unknown
  >;

describe("maxTurns", () => {
  test("Claude Code's agent file gets it", () => {
    const plan = planFor(project(LIMITED), "claude-code");
    expect(plan.problems).toEqual([]);
    expect(front(fileOf(plan, ".claude/agents/lead.md")).maxTurns).toBe(25);
    expect(
      front(fileOf(plan, ".claude/agents/publisher.md")).maxTurns,
    ).toBeUndefined();
  });

  test("Codex and Copilot can't limit turns, and plan says so", () => {
    const codex = planFor(project(LIMITED, codexTools()), "codex");
    expect(fileOf(codex, ".codex/config.toml")).not.toContain("turn");
    expect(codex.notes).toContain(
      "Agent lead: Codex has no per-agent turn limit, so maxTurns isn't set there; the policy hook still judges every call.",
    );
    const copilot = planFor(project(LIMITED, copilotTools()), "copilot");
    expect(copilot.notes).toContain(
      "Agent lead: Copilot has no per-agent turn limit, so maxTurns isn't set there; the policy hook still judges every call.",
    );
  });

  test("a value that isn't a whole number from 1 is refused", () => {
    const zero = project({
      ...LIMITED,
      "resources/agents.yaml": LIMITED["resources/agents.yaml"].replace(
        "maxTurns: 25",
        "maxTurns: 0",
      ),
    });
    expect(() => planFor(zero, "claude-code")).toThrow(
      "spec.maxTurns: Too small",
    );
  });
});
