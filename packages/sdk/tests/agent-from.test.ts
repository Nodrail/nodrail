import { describe, expect, test } from "vitest";
import {
  formatOfFile,
  isNotAgent,
  readAgentSource,
  resolveProject,
  type SourceAgent,
} from "../src/yaml";
import { memoryHost } from "./support/project-host";

const front = (fields: string, body = "Body.\n") =>
  `---\n${fields}\n---\n${body}`;

const agentOf = (value: ReturnType<typeof readAgentSource>) => {
  if (typeof value === "string" || isNotAgent(value))
    throw new Error(JSON.stringify(value));
  return value;
};

describe("the agent file adapters", () => {
  test("claude-agent/v1: every canonical field, the body exact, the rest named", () => {
    const read = agentOf(
      readAgentSource(
        "claude-agent/v1",
        front(
          "name: rev\ndescription: Reviews.\ntools: Read, Grep\ndisallowedTools: [Write]\nmodel: sonnet\neffort: high\nskills: a, b\ncolor: blue",
          "You review.\n\nKeep it short.",
        ),
        "rev.md",
      ),
    );
    expect(read).toEqual<SourceAgent>({
      name: "rev",
      description: "Reviews.",
      body: "You review.\n\nKeep it short.",
      model: "sonnet",
      effort: "high",
      maxTurns: null,
      tools: ["Read", "Grep"],
      disallowedTools: ["Write"],
      skills: ["a", "b"],
      unknown: ["color"],
      issues: [],
    });
  });

  test("claude-agent/v1: values it can't carry are said, and the name falls back to the file", () => {
    const read = agentOf(
      readAgentSource(
        "claude-agent/v1",
        front("description: d\ntools: 3\nmodel: ''\neffort: huge\nskills: [x]"),
        "dir/helper.md",
      ),
    );
    expect(read.name).toBe("helper");
    expect(read.tools).toBeNull();
    expect(read.effort).toBeNull();
    expect(read.issues).toEqual([
      "dir/helper.md: tools isn't a list of tool names",
      "dir/helper.md: model isn't a name",
      'dir/helper.md: effort "huge" isn\'t one Nodrail knows (low, medium, high, xhigh, max)',
    ]);
  });

  test("a Markdown file that isn't an agent, and one that can't be read", () => {
    expect(readAgentSource("claude-agent/v1", "# Notes\n", "n.md")).toEqual({
      notAgent: "n.md: no frontmatter",
    });
    expect(
      readAgentSource("copilot-agent/v1", front("title: t"), "n.agent.md"),
    ).toEqual({
      notAgent:
        "n.agent.md: its frontmatter has neither a name nor a description",
    });
    expect(readAgentSource("claude-agent/v1", front("name: [x"), "b.md")).toBe(
      "b.md: its frontmatter isn't valid YAML",
    );
    expect(
      readAgentSource("claude-agent/v1", front("description: [x"), "d.md"),
    ).toBe("d.md: its frontmatter isn't valid YAML");
    // Frontmatter that can't be read and names no agent is a note's.
    expect(
      readAgentSource("claude-agent/v1", front("- a\n- b"), "l.md"),
    ).toEqual({
      notAgent:
        "l.md: its frontmatter can't be read, and has no name or description",
    });
    expect(
      readAgentSource("claude-agent/v1", front("title: [x\ntags: a"), "t.md"),
    ).toEqual({
      notAgent:
        "t.md: its frontmatter can't be read, and has no name or description",
    });
    expect(
      readAgentSource("claude-agent/v1", "x".repeat(1_000_001), "big.md"),
    ).toBe("big.md: it is over 1 MB, more than an agent file holds");
  });

  test("codex-agent/v1: developer_instructions is the body, model_reasoning_effort the effort", () => {
    const read = agentOf(
      readAgentSource(
        "codex-agent/v1",
        'name = "rev"\ndescription = "Reviews."\nmodel = "gpt-5"\nmodel_reasoning_effort = "low"\nsandbox_mode = "read-only"\ndeveloper_instructions = """\nYou review.\n"""\n',
        "rev.toml",
      ),
    );
    expect(read).toMatchObject({
      name: "rev",
      description: "Reviews.",
      body: "You review.\n",
      model: "gpt-5",
      effort: "low",
      tools: null,
      unknown: ["sandbox_mode"],
    });
    expect(readAgentSource("codex-agent/v1", "name = ", "x.toml")).toBe(
      "x.toml: it isn't valid TOML",
    );
    expect(
      agentOf(readAgentSource("codex-agent/v1", "", "e.toml")),
    ).toMatchObject({ name: "e", body: "" });
  });

  test("copilot-agent/v1: its tool names become Claude Code's; its model isn't carried", () => {
    const read = agentOf(
      readAgentSource(
        "copilot-agent/v1",
        front(
          "name: rev\ndescription: d\ntools: [read, search, github/create_issue, docs/*, frobnicate]\nmodel: gpt-5",
        ),
        "rev.agent.md",
      ),
    );
    expect(read.tools).toEqual([
      "Read",
      "Grep",
      "Glob",
      "mcp__github__create_issue",
      "mcp__docs",
    ]);
    expect(read.model).toBeNull();
    expect(read.issues).toEqual([
      'rev.agent.md: model "gpt-5" is a Copilot model name; Nodrail doesn\'t carry it to the other hosts',
      "rev.agent.md: tool frobnicate has no Claude Code name, so it isn't carried",
    ]);
    expect(
      agentOf(
        readAgentSource(
          "copilot-agent/v1",
          front("name: a\ntools: ['*']"),
          "a.agent.md",
        ),
      ).tools,
    ).toBeNull();
    expect(
      agentOf(
        readAgentSource(
          "copilot-agent/v1",
          front("name: a\ntools: 1"),
          "a.agent.md",
        ),
      ).issues,
    ).toEqual(["a.agent.md: tools isn't a list of tool names"]);
  });

  test("each host's file name says its format", () => {
    expect(formatOfFile("a.agent.md")).toBe("copilot-agent/v1");
    expect(formatOfFile("a.md")).toBe("claude-agent/v1");
    expect(formatOfFile("a.toml")).toBe("codex-agent/v1");
    expect(formatOfFile("a.txt")).toBeNull();
  });
});

const api = "apiVersion: nodrail.com/v1alpha1";
const agentDoc = (spec: string) =>
  `${api}\nkind: Agent\nmetadata: { name: rev }\nspec:\n${spec}\n---\n${api}\nkind: Team\nmetadata: { name: t }\nspec: { members: [rev] }\n`;
const SOURCE = front(
  "name: rev\ndescription: Reviews.\ntools: Read\neffort: high\nmodel: sonnet\nskills: [check]\ncolor: red",
  "You review.\n",
);

function resolved(
  spec: string,
  files: Record<string, string> = {},
  links: Record<string, string | undefined> = {},
) {
  return resolveProject({
    host: memoryHost(
      {
        "nodrail.yaml":
          "kind: nodrail.project/v1\nresources: ./setup/agents.yaml\n",
        "setup/agents.yaml": agentDoc(spec),
        ...files,
      },
      links,
    ),
    catalog: [],
  });
}

const problems = (result: ReturnType<typeof resolveProject>) =>
  result.problems.map((problem) => `${problem.ref}: ${problem.message}`);

describe("an Agent's from", () => {
  test("resolves into the canonical Agent, nodrail.yaml's fields winning, and is read as an input", () => {
    const result = resolved(
      "  from: { path: ../src/rev.md, format: claude-agent/v1 }\n  skills: [../skills/check]\n  effort: low\n  instructions: ../own.md",
      {
        "src/rev.md": SOURCE,
        "skills/check/SKILL.md": "---\nname: check\n---\n",
        "own.md": "Mine.\n",
      },
    );
    expect(problems(result)).toEqual([]);
    const agent = result.setup.agents[0]!;
    expect(agent).toMatchObject({
      description: "Reviews.",
      tools: ["Read"],
      effort: "low",
      model: "sonnet",
      instructions: "own.md",
      skills: ["skills/check"],
      source: {
        path: "src/rev.md",
        format: "claude-agent/v1",
        body: "You review.\n",
        unknown: ["color"],
        issues: [],
        overrides: [
          "effort: nodrail.yaml's low replaces src/rev.md's high",
          "instructions: ../own.md replaces the instructions in src/rev.md",
        ],
      },
    });
    expect(result.inputs.map((input) => input.path)).toContain("src/rev.md");
  });

  test("a skill the file preloads must be among the Agent's folders", () => {
    const result = resolved(
      "  from: { path: ../src/rev.md, format: claude-agent/v1 }",
      { "src/rev.md": SOURCE },
    );
    expect(problems(result)).toEqual([
      "../src/rev.md: It preloads skill check: list that skill's folder under skills",
    ]);
  });

  test("never where nodrail writes, nor out of the project, nor round a loop", () => {
    expect(
      problems(
        resolved(
          "  from: { path: ../.claude/agents/rev.md, format: claude-agent/v1 }",
          {
            ".claude/agents/rev.md": SOURCE,
          },
        ),
      ),
    ).toEqual([
      "../.claude/agents/rev.md: nodrail apply writes there, so an Agent can't be read from it; point from at the file you edit",
    ]);
    expect(
      problems(
        resolved(
          "  from: { path: ../src/rev.md, format: claude-agent/v1 }",
          {},
          { "src/rev.md": undefined },
        ),
      ),
    ).toEqual(["../src/rev.md: The path leaves the project folder"]);
    const looping = resolveProject({
      host: {
        ...memoryHost({
          "nodrail.yaml":
            "kind: nodrail.project/v1\nresources: ./setup/agents.yaml\n",
          "setup/agents.yaml": agentDoc(
            "  from: { path: ../src/rev.md, format: claude-agent/v1 }",
          ),
        }),
        real: (path) => {
          if (path === "src/rev.md")
            throw Object.assign(new Error("loop"), { code: "ELOOP" });
          return path;
        },
      },
      catalog: [],
    });
    expect(problems(looping)).toEqual([
      "../src/rev.md: The link leads round in a loop",
    ]);
  });

  test("a missing file, a file that isn't an agent, and one that can't be read", () => {
    const from = "  from: { path: ../src/rev.md, format: claude-agent/v1 }";
    expect(problems(resolved(from))).toEqual(["../src/rev.md: No such file"]);
    expect(problems(resolved(from, { "src/rev.md": "# Notes\n" }))).toEqual([
      "../src/rev.md: src/rev.md: no frontmatter, so it isn't a claude-agent/v1 agent file",
    ]);
    expect(
      problems(resolved(from, { "src/rev.md": front("name: [x") })),
    ).toEqual(["../src/rev.md: src/rev.md: its frontmatter isn't valid YAML"]);
  });

  test("an unknown format is refused by the grammar", () => {
    const result = resolved(
      "  from: { path: ../src/rev.md, format: cursor-agent/v1 }",
      { "src/rev.md": SOURCE },
    );
    expect(problems(result).join("\n")).toContain(
      "One of claude-agent/v1, codex-agent/v1, copilot-agent/v1",
    );
  });
});
