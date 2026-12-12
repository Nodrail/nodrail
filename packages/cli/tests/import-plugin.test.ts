// `nodrail import --plugin <folder>`: a Claude Code plugin's agents, skills
// and MCP servers into nodrail.yaml, and everything else it brings named.
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { filesUnder, project, windows } from "./support/setup-project.ts";

const agent = (front: string, body: string) => `---\n${front}\n---\n${body}`;

const LEDGER = `const { createInterface } = require("node:readline");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "ledger", version: "1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "record", inputSchema: { type: "object", properties: {} } }] } });
});
`;

const KIT: Record<string, string> = {
  "vendor/kit/.claude-plugin/plugin.json": JSON.stringify({
    name: "kit",
    version: "1.0.0",
    description: "A desk kit.",
    outputStyles: "./styles",
  }),
  "vendor/kit/agents/support.md": agent(
    "name: support\ndescription: Answers.\ntools: Read, mcp__plugin_kit_ledger__record\nskills: [answer]",
    "Answer, then record it.\n",
  ),
  "vendor/kit/agents/triage.md": agent(
    "name: triage\ndescription: Sorts.\npermissionMode: plan",
    "Sort.\n",
  ),
  "vendor/kit/skills/answer/SKILL.md":
    "---\nname: answer\ndescription: How to answer.\n---\nSteps.\n",
  "vendor/kit/commands/close.md": "Close the ticket.\n",
  "vendor/kit/hooks/hooks.json": JSON.stringify({
    hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "x" }] }] },
  }),
  "vendor/kit/.mcp.json": JSON.stringify({
    mcpServers: {
      ledger: {
        command: process.execPath,
        args: ["${CLAUDE_PLUGIN_ROOT}/ledger.cjs"],
      },
    },
  }),
  "vendor/kit/ledger.cjs": LEDGER,
};

describe("nodrail import --plugin", () => {
  test("its agents, skills and servers are carried; its hooks, commands and the rest are named", async () => {
    const p = project(KIT);
    const { code, out } = await p.run(
      "import",
      "--plugin",
      "vendor/kit",
      "--yes",
    );
    expect(code).toBe(0);
    expect(out).toContain("+ support");
    expect(out).toContain("+ triage");
    expect(out).toContain("+ answer");
    expect(out).toContain("+ ledger");
    expect(out).toContain(
      "plugin kit: its hooks aren't carried. While the plugin stays installed they keep running beside Nodrail's hook",
    );
    expect(out).toContain("plugin kit: its commands (vendor/kit/commands)");
    expect(out).toContain("plugin kit: outputStyles isn't carried");
    expect(out).toContain(
      "permissionMode has no place in a Nodrail Agent: what an agent may do is your policy's to decide",
    );
    expect(out).toContain(
      "uninstall the plugin, or the host offers each of them twice",
    );
    const manifest = parse(p.read("nodrail.yaml")) as Record<string, any>;
    // The plugin's folder, in place of the variable only an installed plugin has.
    expect(manifest.connections.ledger).toEqual({
      command: process.execPath,
      args: ["./vendor/kit/ledger.cjs"],
      operations: { record: {} },
    });
    const resources = p.read("agents/agents.yaml");
    expect(resources).toContain("mcp__ledger__record");
    expect(resources).not.toContain("mcp__plugin_kit_");
  });

  test("after it, plan is clean, and apply then destroy leaves the project as it was", async () => {
    const p = project(KIT);
    expect(
      (await p.run("import", "--plugin", "vendor/kit", "--yes")).code,
    ).toBe(0);
    expect((await p.run("add", "@nodrail/read-only")).code).toBe(0);
    const before = filesUnder(p.cwd);
    const plan = p.plan();
    expect(plan.problems).toEqual([]);
    const applied = await p.run("apply", "--yes");
    expect(applied.err, applied.out).toBe("");
    expect(applied.code).toBe(0);
    expect(p.read(".claude/agents/support.md")).toContain(
      "mcp__ledger__record",
    );
    expect((await p.run("destroy", "--yes")).code).toBe(0);
    const after = filesUnder(p.cwd);
    for (const [path, content] of Object.entries(before))
      if (!path.startsWith(".nodrail/"))
        expect(after[path], path).toEqual(content);
  });

  test("a folder that isn't a plugin stops it", async () => {
    const p = project({
      "vendor/none/agents/a.md": agent("name: a\ndescription: A.", "A.\n"),
    });
    const { code, err } = await p.run(
      "import",
      "--plugin",
      "vendor/none",
      "--dry-run",
    );
    expect(code).toBe(1);
    expect(err).toContain("not a Claude Code plugin");
  });

  test("a server run from the plugin's folder isn't carried from a plugin outside the project", async () => {
    const p = project({});
    const outside = project(KIT);
    const { out } = await p.run(
      "import",
      "--plugin",
      `${outside.cwd}/vendor/kit`,
      "--dry-run",
    );
    expect(out).toContain(
      "plugin kit: server ledger runs from ${CLAUDE_PLUGIN_ROOT}, and the plugin is outside the project, so it isn't carried",
    );
  });

  describe("a skill no agent preloads", () => {
    const LINT = "---\nname: lint\ndescription: How to lint.\n---\nSteps.\n";
    const WITH_LINT = {
      ...KIT,
      "vendor/kit/skills/lint/SKILL.md": LINT,
      "vendor/kit/skills/lint/scripts/run.sh": "#!/bin/sh\necho lint\n",
    };

    test("is carried as a project skill, listed, and outlives the plugin", async () => {
      const p = project(WITH_LINT);
      const { code, out } = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--yes",
      );
      expect(code, out).toBe(0);
      expect(out).toContain("Project skills (1)");
      expect(out).toMatch(
        /\+ lint\s+from vendor\/kit\/skills\/lint, to \.claude\/skills\/lint: SKILL\.md, scripts\/run\.sh/,
      );
      expect(out).toContain("Nodrail doesn't check what a skill says to do");
      expect(out).not.toContain("so it isn't copied");
      expect((await p.run("add", "@nodrail/read-only")).code).toBe(0);
      rmSync(join(p.cwd, "vendor/kit/skills/lint"), { recursive: true });
      const before = filesUnder(p.cwd);
      const applied = await p.run("apply", "--yes");
      expect(applied.code, applied.out + applied.err).toBe(0);
      expect(p.read(".claude/skills/lint/SKILL.md")).toBe(LINT);
      expect((await p.run("destroy", "--yes")).code).toBe(0);
      expect(p.read(".claude/skills/lint/SKILL.md")).toBe(LINT);
      const after = filesUnder(p.cwd);
      for (const [path, content] of Object.entries(before))
        expect(after[path], path).toEqual(content);
    });

    test("from a plugin outside the project, it stays once the plugin is gone", async () => {
      const p = project({});
      const outside = project(WITH_LINT);
      const { code, out } = await p.run(
        "import",
        "--plugin",
        `${outside.cwd}/vendor/kit`,
        "--yes",
      );
      expect(code, out).toBe(0);
      rmSync(outside.cwd, { recursive: true });
      expect((await p.run("add", "@nodrail/read-only")).code).toBe(0);
      const applied = await p.run("apply", "--yes");
      expect(applied.code, applied.out + applied.err).toBe(0);
      expect(p.read(".claude/skills/lint/SKILL.md")).toBe(LINT);
      expect(p.read(".claude/skills/answer/SKILL.md")).toContain("Steps.");
    });

    test("pointed at with --skills as well, it is still carried", async () => {
      const p = project(WITH_LINT);
      const { out } = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--skills",
        "vendor/kit/skills",
        "--yes",
      );
      expect(out).toContain("Project skills (1)");
      expect(p.read(".claude/skills/lint/SKILL.md")).toBe(LINT);
    });

    test("one already there with other content stops the import; nothing is written", async () => {
      const p = project({
        ...WITH_LINT,
        ".claude/skills/lint/scripts/run.sh": "mine\n",
      });
      const { code, out } = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--yes",
      );
      expect(code).toBe(1);
      expect(out).toContain(
        "Already there, with other content: .claude/skills/lint/scripts/run.sh",
      );
      expect(p.read(".claude/skills/lint/scripts/run.sh")).toBe("mine\n");
      expect(existsSync(join(p.cwd, "nodrail.yaml"))).toBe(false);
    });

    test("a file over 1 MB, a variable only a plugin has, and a name that isn't one are said", async () => {
      const p = project({
        ...WITH_LINT,
        "vendor/kit/skills/lint/big.bin": "x".repeat(1_000_001),
        "vendor/kit/skills/paths/SKILL.md":
          "---\nname: paths\n---\nRun ${CLAUDE_PLUGIN_ROOT}/bin/x.\n",
        "vendor/kit/skills/.hidden/SKILL.md": LINT,
      });
      const { out } = await p.run("import", "--plugin", "vendor/kit", "--yes");
      expect(out).toMatch(/lint\/big\.bin is over 1 MB.*is copied without it/);
      expect(out).toContain(
        "skill paths names ${CLAUDE_PLUGIN_ROOT} in SKILL.md, which only an installed plugin has",
      );
      expect(out).toContain(
        "vendor/kit/skills/.hidden: its name isn't one a project skill can have",
      );
      expect(existsSync(join(p.cwd, ".claude/skills/lint/big.bin"))).toBe(
        false,
      );
      expect(existsSync(join(p.cwd, ".claude/skills/.hidden"))).toBe(false);
      const strict = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--strict",
        "--force",
        "--yes",
      );
      expect(strict.code).toBe(1);
    });

    test.skipIf(windows)(
      "a link out of the plugin isn't copied, and nothing is written through a link",
      async () => {
        const p = project(WITH_LINT);
        const outside = project({ "secret.txt": "marker-secret\n" });
        symlinkSync(
          join(outside.cwd, "secret.txt"),
          join(p.cwd, "vendor/kit/skills/lint/notes.txt"),
        );
        const first = await p.run(
          "import",
          "--plugin",
          "vendor/kit",
          "--dry-run",
        );
        expect(first.out).toMatch(
          /lint\/notes\.txt is a link to .*leads outside/,
        );
        expect(first.out).not.toContain("marker-secret");

        mkdirSync(join(p.cwd, ".claude"));
        symlinkSync(outside.cwd, join(p.cwd, ".claude/skills"));
        const second = await p.run(
          "import",
          "--plugin",
          "vendor/kit",
          "--force",
          "--yes",
        );
        expect(second.code).toBe(1);
        expect(second.out).toContain(
          ".claude/skills/lint/SKILL.md goes through a link",
        );
        expect(existsSync(join(outside.cwd, "lint"))).toBe(false);
      },
    );
  });
});
