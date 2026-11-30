import { describe, expect, test } from "vitest";
import {
  codexTools,
  copilotTools,
  fileOf,
  locked,
  planFor,
  RESOURCES,
  windows,
} from "./support/setup-project.ts";

/** The test team, with no start agent. */
const NO_ENTRY = {
  ...RESOURCES,
  "resources/team.yaml": RESOURCES["resources/team.yaml"]!.replace(
    "  entry: lead\n",
    "",
  ),
};

describe("a team with no start agent", () => {
  test("Claude Code: settings set no agent, the hook names none, and plan says so", async () => {
    const p = await locked(NO_ENTRY);
    const plan = planFor(p, "claude-code");
    expect(plan.entry).toBeNull();
    const settings = plan.merged[".claude/settings.json"]!;
    expect(settings).not.toHaveProperty("agent");
    const hook = JSON.stringify(settings.hooks);
    expect(hook).toContain("nodrail policy hook");
    expect(hook).not.toContain("--agent");
    const { out } = await p.run("plan");
    expect(out).toContain(
      "team release, no start agent: sessions start as your own and may start any member",
    );
    expect(out).toContain("no start agent; the policy hook");
  });

  test("Claude Code: an agent the person set stays theirs, no conflict", async () => {
    const p = await locked({
      ...NO_ENTRY,
      ".claude/settings.json": JSON.stringify({ agent: "mine" }),
    });
    const plan = planFor(p, "claude-code");
    const step = plan.steps.find((s) => s.path === ".claude/settings.json")!;
    expect(step.action).toBe("update");
    expect(plan.merged[".claude/settings.json"]!.agent).toBe("mine");
  });

  test.skipIf(windows)(
    "Claude Code: dropping the entry takes out the agent nodrail set",
    async () => {
      const p = await locked();
      expect((await p.run("apply", "--yes")).code).toBe(0);
      expect(JSON.parse(p.read(".claude/settings.json")).agent).toBe("lead");
      p.write("resources/team.yaml", NO_ENTRY["resources/team.yaml"]);
      expect((await p.run("policy", "lock")).code).toBe(0);
      expect((await p.run("apply", "--yes")).code).toBe(0);
      expect(JSON.parse(p.read(".claude/settings.json"))).not.toHaveProperty(
        "agent",
      );
    },
  );

  test.skipIf(windows)(
    "Codex: every member is an agent file, the config starts no one, the hook names none",
    async () => {
      const p = await locked(
        {
          ...NO_ENTRY,
          "nodrail.yaml": NO_ENTRY["nodrail.yaml"]!.replace(
            "claude-code",
            "codex",
          ),
        },
        codexTools(),
      );
      const plan = planFor(p, "codex");
      const config = fileOf(plan, ".codex/config.toml");
      expect(config).not.toContain("developer_instructions");
      expect(config).toContain("[agents]\nenabled = true");
      expect(plan.files.map((file) => file.path)).toEqual(
        expect.arrayContaining([
          ".codex/agents/lead.toml",
          ".codex/agents/publisher.toml",
        ]),
      );
      expect(fileOf(plan, ".codex/hooks.json")).not.toContain("--agent");
    },
  );

  test.skipIf(windows)(
    "Copilot: the hook names no agent, and the session starts as the person's",
    async () => {
      const p = await locked(
        {
          ...NO_ENTRY,
          "nodrail.yaml": NO_ENTRY["nodrail.yaml"]!.replace(
            "claude-code",
            "copilot",
          ),
        },
        copilotTools(),
      );
      const plan = planFor(p, "copilot");
      expect(fileOf(plan, ".github/hooks/nodrail.json")).not.toContain(
        "--agent",
      );
    },
  );

  test("an entry still starts the session as it, as before", async () => {
    const p = await locked();
    const plan = planFor(p, "claude-code");
    expect(plan.entry).toBe("lead");
    expect(plan.merged[".claude/settings.json"]!.agent).toBe("lead");
    expect(
      JSON.stringify(plan.merged[".claude/settings.json"]!.hooks),
    ).toContain("--agent lead");
  });
});
