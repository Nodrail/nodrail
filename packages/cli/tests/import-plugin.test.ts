// `nodrail import --plugin <folder>`: a Claude Code plugin's agents, skills
// and MCP servers into nodrail.yaml, and everything else it brings named.
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { filesUnder, project } from "./support/setup-project.ts";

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
});
