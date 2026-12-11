import {
  chmodSync,
  closeSync,
  fstatSync,
  openSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { describe, expect, test, vi } from "vitest";

/** Writes to fail, by text they hold, as a full disk would. */
const failing = vi.hoisted(() => ({ write: null as string | null, times: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const writeSync = ((fd: number, buffer: Buffer, ...rest: number[]) => {
    if (
      failing.times > 0 &&
      failing.write !== null &&
      Buffer.isBuffer(buffer) &&
      buffer.toString().includes(failing.write)
    ) {
      failing.times -= 1;
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
        code: "ENOSPC",
      });
    }
    return fs.writeSync(fd, buffer, ...rest);
  }) as typeof fs.writeSync;
  return { ...fs, default: { ...fs, writeSync }, writeSync };
});
import { parse } from "yaml";
import { parse as parseToml } from "smol-toml";
import { checkDocumentedCommand } from "../src/cli.ts";
import { readAdopted } from "../src/setup/adopted.ts";
import { linkForm, linkText } from "../src/import/sources.ts";
import { fakeIo } from "./support/fake-io.ts";
import {
  codexTools,
  copilotTools,
  filesUnder,
  planFor,
  project,
  windows,
} from "./support/setup-project.ts";

/**
 * A real setup's shape, from scratch: five Claude Code agents with tools,
 * effort, model and skills, a skills folder, an `.mcp.json`, and a
 * CLAUDE.md that stays as it is.
 */
const agent = (front: string, body: string) => `---\n${front}\n---\n${body}`;
export const CLAUDE_SETUP: Record<string, string> = {
  ".claude/agents/reviewer.md": agent(
    "name: reviewer\ndescription: Reviews a diff for bugs. Use after every change.\ntools: Read, Grep, Glob, Bash(git diff *)\nmodel: sonnet\neffort: high\nskills: [checklist]",
    "You review diffs.\n\nBe brief.\n",
  ),
  ".claude/agents/writer.md": agent(
    "name: writer\ndescription: Writes docs.\ntools:\n  - Read\n  - Write\n  - mcp__docs__search\neffort: low",
    "You write docs from the code.\n",
  ),
  ".claude/agents/planner.md": agent(
    "name: planner\ndescription: Plans work.\nmodel: opus\neffort: max\ndisallowedTools: Write, Edit",
    "You plan.\n",
  ),
  ".claude/agents/tester.md": agent(
    "name: tester\ndescription: Runs tests.\ntools: Bash, Read\neffort: medium\nskills: [checklist, test-style]",
    "You run the tests and report.\n",
  ),
  ".claude/agents/scout.md": agent(
    "name: scout\ndescription: Finds files.\ntools: Glob, Grep",
    "You find things.",
  ),
  ".claude/skills/checklist/SKILL.md":
    "---\nname: checklist\ndescription: The review checklist.\n---\nCheck each item.\n",
  ".claude/skills/checklist/items.md": "- tests\n- docs\n",
  ".claude/skills/test-style/SKILL.md":
    "---\nname: test-style\ndescription: How tests are written.\n---\nOne behaviour per test.\n",
  ".claude/skills/unused/SKILL.md":
    "---\nname: unused\ndescription: Nobody preloads it.\n---\n",
  ".mcp.json": `${JSON.stringify(
    {
      mcpServers: {
        docs: { command: "docs-mcp", args: ["--root", "."] },
        remote: { type: "http", url: "https://mcp.example.test" },
      },
    },
    null,
    2,
  )}\n`,
  "CLAUDE.md": "Project notes.\n",
};

/** A frontmatter file's fields and body. */
function readAgent(text: string) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text)!;
  return { front: parse(match[1]!) as Record<string, unknown>, body: match[2] };
}

/** A file's inode and text, read through one handle. */
function opened(path: string) {
  const handle = openSync(path, "r");
  try {
    return { ino: fstatSync(handle).ino, text: readFileSync(handle, "utf8") };
  } finally {
    closeSync(handle);
  }
}

/** Whether this machine lets a test make links (Windows may not). */
const canLink = (() => {
  const folder = mkdtempSync(join(tmpdir(), "nodrail-link-"));
  try {
    writeFileSync(join(folder, "to"), "");
    symlinkSync("to", join(folder, "from"));
    return true;
  } catch {
    return false;
  }
})();

const tools = (value: unknown) =>
  typeof value === "string"
    ? value.split(",").map((each) => each.trim())
    : value;

describe("nodrail import, from Claude Code", () => {
  test("imports every agent with its tools, effort, model and skills, and says what it can't carry", async () => {
    const p = project(CLAUDE_SETUP);
    const before = filesUnder(p.cwd);
    const { code, out } = await p.run("import", "--yes");
    expect(code).toBe(0);
    expect(out).toContain("Found setup for Claude Code.");
    for (const name of ["planner", "reviewer", "scout", "tester", "writer"])
      expect(out).toMatch(
        new RegExp(`\\+ ${name}\\s+from \\.claude/agents/${name}\\.md`),
      );
    expect(out).toContain("= CLAUDE.md: Claude Code keeps reading it");
    expect(out).toContain(
      "= .claude/skills/unused: no agent preloads this skill",
    );
    expect(out).toContain(
      // A remote server is carried like any other, once an agent names its tools.
      "! .mcp.json: server remote isn't carried. A Nodrail connection lists the tools agents may call, and no agent's tools name one (mcp__remote__<tool>).",
    );
    // The host files are exactly as they were.
    for (const [path, content] of Object.entries(before))
      expect(readFileSync(join(p.cwd, path)).equals(content), path).toBe(true);
    const documents = p
      .read("agents/agents.yaml")
      .split("\n---\n")
      .map(
        (doc) =>
          parse(doc) as {
            kind: string;
            metadata: { name: string };
            spec: Record<string, unknown>;
          },
      );
    const reviewer = documents.find(
      (doc) => doc.metadata.name === "reviewer",
    )!.spec;
    expect(reviewer).toEqual({
      description: "Reviews a diff for bugs. Use after every change.",
      instructions: "./reviewer.md",
      skills: ["./skills/checklist"],
      model: "sonnet",
      effort: "high",
      tools: ["Read", "Grep", "Glob", "Bash(git diff *)"],
    });
    expect(
      documents.find((doc) => doc.metadata.name === "planner")!.spec,
    ).toMatchObject({
      disallowedTools: ["Write", "Edit"],
      effort: "max",
    });
    const team = documents.find((doc) => doc.kind === "Team")!.spec;
    expect(team).toEqual({
      members: ["planner", "reviewer", "scout", "tester", "writer"],
      handoffs: [],
    });
    expect(team).not.toHaveProperty("entry");
    expect(p.read("agents/reviewer.md")).toBe(
      "You review diffs.\n\nBe brief.\n",
    );
    expect(p.read("agents/skills/checklist/items.md")).toBe(
      "- tests\n- docs\n",
    );
    const manifest = parse(p.read("nodrail.yaml")) as Record<string, any>;
    expect(manifest.runtime).toBe("claude-code");
    expect(manifest.connections.docs).toEqual({
      command: "docs-mcp",
      args: ["--root", "."],
      operations: { search: {} },
    });
  });

  test("plan right after import changes no host file but rewrites the agents it took over, and says why", async () => {
    const p = project(CLAUDE_SETUP);
    expect((await p.run("import", "--yes")).code).toBe(0);
    expect((await p.run("add", "@nodrail/read-only")).code).toBe(0);
    const plan = planFor(p, "claude-code");
    const steps = new Map(plan.steps.map((step) => [step.path, step]));
    for (const name of ["planner", "reviewer", "scout", "tester", "writer"]) {
      const step = steps.get(`.claude/agents/${name}.md`)!;
      expect(step.action).toBe("update");
      expect(step.why).toContain(
        "replaces your imported file, which nodrail destroy puts back",
      );
    }
    for (const path of [
      ".claude/skills/checklist/SKILL.md",
      ".claude/skills/checklist/items.md",
      ".claude/skills/test-style/SKILL.md",
    ])
      expect(steps.get(path)?.action).toBe("keep");
    expect(steps.get(".mcp.json")?.action).toBe("update");
    expect(plan.steps.filter((step) => step.action === "conflict")).toEqual([]);
    // The rewritten agents say the same: fields and instructions.
    for (const name of ["planner", "reviewer", "scout", "tester", "writer"]) {
      const was = readAgent(CLAUDE_SETUP[`.claude/agents/${name}.md`]!);
      const now = readAgent(
        plan.files
          .find((file) => file.path === `.claude/agents/${name}.md`)!
          .content.toString(),
      );
      expect(now.body).toBe(
        was.body.endsWith("\n") ? was.body : `${was.body}\n`,
      );
      for (const key of Object.keys(was.front))
        expect(
          key === "tools" || key === "disallowedTools"
            ? tools(now.front[key])
            : now.front[key],
          `${name}.${key}`,
        ).toEqual(
          key === "tools" || key === "disallowedTools"
            ? tools(was.front[key])
            : was.front[key],
        );
    }
  });

  /** CLAUDE_SETUP without its connection, which apply would have to start. */
  function unconnected() {
    const files = { ...CLAUDE_SETUP };
    delete files[".mcp.json"];
    files[".claude/agents/writer.md"] = files[
      ".claude/agents/writer.md"
    ]!.replace("  - mcp__docs__search\n", "");
    return project(files);
  }

  /** The plan's conflicts, by path. */
  const conflicts = (p: ReturnType<typeof project>) =>
    Object.fromEntries(
      planFor(p, "claude-code")
        .steps.filter((step) => step.action === "conflict")
        .map((step) => [step.path, step.why]),
    );

  test.skipIf(windows)(
    "apply takes over the imported files; destroy puts every one back as it was, and apply sets them up again",
    async () => {
      const p = unconnected();
      const before = filesUnder(p.cwd);
      expect((await p.run("import", "--yes")).code).toBe(0);
      expect((await p.run("add", "@nodrail/read-only")).code).toBe(0);
      const applied = await p.run("apply", "--yes");
      expect(applied.err).toBe("");
      expect(applied.code).toBe(0);
      const reviewer = readAgent(p.read(".claude/agents/reviewer.md"));
      expect(reviewer.front).toMatchObject({
        tools: "Read, Grep, Glob, Bash(git diff *)",
        effort: "high",
        model: "sonnet",
        skills: ["checklist"],
      });
      const settings = JSON.parse(p.read(".claude/settings.json"));
      expect(settings).not.toHaveProperty("agent");
      const imported = nodrailFiles(p.cwd);
      for (const round of [1, 2]) {
        expect((await p.run("destroy", "--yes")).code, `round ${round}`).toBe(
          0,
        );
        for (const [path, content] of Object.entries(before))
          expect(readFileSync(join(p.cwd, path)).equals(content), path).toBe(
            true,
          );
        // As import left it: its record and copies stay for the next apply.
        expect(nodrailFiles(p.cwd)).toEqual(imported);
        expect(existsSync(join(p.cwd, ".claude/settings.json"))).toBe(false);
        if (round === 2) break;
        const again = await p.run("apply", "--yes");
        expect(again.err).toBe("");
        expect(again.code).toBe(0);
        expect(readAgent(p.read(".claude/agents/reviewer.md")).front).toEqual(
          reviewer.front,
        );
      }
    },
  );

  test.skipIf(windows)(
    "after destroy, an imported file the person removed stays removed until they say otherwise",
    async () => {
      const p = unconnected();
      expect((await p.run("import", "--yes")).code).toBe(0);
      expect((await p.run("add", "@nodrail/read-only")).code).toBe(0);
      expect((await p.run("apply", "--yes")).code).toBe(0);
      const destroyed = await p.run("destroy", "--yes");
      expect(destroyed.code).toBe(0);
      expect(destroyed.out).toContain(
        "Kept: .nodrail/adopted.json and the copies in .nodrail/adopted, what nodrail import took over (.claude/agents/planner.md, ",
      );
      expect(destroyed.out).toContain(
        "Remove both to make those yours: apply then leaves them as they are.",
      );
      // The person's own choice after destroy.
      const reviewer = ".claude/agents/reviewer.md";
      rmSync(join(p.cwd, reviewer));
      expect(conflicts(p)).toEqual({
        [reviewer]: expect.stringContaining(
          `${reviewer} was taken over by nodrail import and removed since, so apply doesn't put it back: take its entry out of .nodrail/adopted.json to have apply write it, or restore it`,
        ),
      });
      expect((await p.run("apply", "--yes")).code).not.toBe(0);
      expect(existsSync(join(p.cwd, reviewer))).toBe(false);
      // Taken out of the record, it is nodrail's to write again.
      const adopted = JSON.parse(p.read(".nodrail/adopted.json"));
      delete adopted.files[reviewer];
      writeFileSync(
        join(p.cwd, ".nodrail/adopted.json"),
        JSON.stringify(adopted),
      );
      expect(conflicts(p)).toEqual({});
      const applied = await p.run("apply", "--yes");
      expect(applied.err).toBe("");
      expect(applied.code).toBe(0);
      expect(existsSync(join(p.cwd, reviewer))).toBe(true);
      // While nodrail holds a file, a removal is put right as before.
      rmSync(join(p.cwd, reviewer));
      expect(conflicts(p)).toEqual({});
    },
  );

  test("an imported .mcp.json server the person removed isn't put back until they say otherwise", async () => {
    const p = project(CLAUDE_SETUP);
    expect((await p.run("import", "--yes")).code).toBe(0);
    const mcp = JSON.parse(p.read(".mcp.json"));
    delete mcp.mcpServers.docs;
    writeFileSync(join(p.cwd, ".mcp.json"), JSON.stringify(mcp));
    expect(conflicts(p)).toEqual({
      ".mcp.json": expect.stringContaining(
        "the server docs was taken over by nodrail import and removed since, so apply doesn't put it back",
      ),
    });
    const adopted = JSON.parse(p.read(".nodrail/adopted.json"));
    delete adopted.mcpServers.docs;
    writeFileSync(
      join(p.cwd, ".nodrail/adopted.json"),
      JSON.stringify(adopted),
    );
    expect(conflicts(p)).toEqual({});
  });

  test("--dry-run, and no terminal without --yes, write nothing", async () => {
    const p = project(CLAUDE_SETUP);
    const dry = await p.run("import", "--dry-run");
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("Dry run: nothing was written.");
    const quiet = await p.run("import");
    expect(quiet.code).toBe(0);
    expect(quiet.out).toContain("run again with --yes");
    expect(existsSync(join(p.cwd, "nodrail.yaml"))).toBe(false);
  });

  test("asks at a terminal, and writes only on yes", async () => {
    const p = project(CLAUDE_SETUP);
    const no = fakeIo({
      cwd: p.cwd,
      home: p.home,
      interactive: true,
      answers: ["n"],
    });
    expect(await no.run("import")).toBe(0);
    expect(existsSync(join(p.cwd, "nodrail.yaml"))).toBe(false);
    const yes = fakeIo({
      cwd: p.cwd,
      home: p.home,
      interactive: true,
      answers: ["y"],
    });
    expect(await yes.run("import")).toBe(0);
    expect(existsSync(join(p.cwd, "nodrail.yaml"))).toBe(true);
  });

  test("--strict refuses anything it can't carry; an existing nodrail.yaml needs --force", async () => {
    const p = project(CLAUDE_SETUP);
    const strict = await p.run("import", "--yes", "--strict");
    expect(strict.code).toBe(1);
    expect(strict.out).toContain("--strict:");
    expect(existsSync(join(p.cwd, "nodrail.yaml"))).toBe(false);
    p.write("nodrail.yaml", "kind: nodrail.project/v1\n");
    const taken = await p.run("import", "--yes");
    expect(taken.code).toBe(1);
    expect(taken.out).toContain(
      "Already there, with other content: nodrail.yaml",
    );
    expect((await p.run("import", "--yes", "--force")).code).toBe(0);
  });

  test("each field it has no place for is named, never dropped quietly", async () => {
    const dropped = [
      "color",
      "permissionMode",
      "hooks",
      "mcpServers",
      "memory",
      "background",
      "isolation",
    ];
    const p = project({
      ".claude/agents/fancy.md": agent(
        [
          "name: fancy",
          "description: Has extras.",
          "color: blue",
          "permissionMode: plan",
          "hooks: { PreToolUse: [] }",
          "mcpServers: [db]",
          "memory: project",
          "background: true",
          "isolation: worktree",
          "maxTurns: 3",
        ].join("\n"),
        "Hi.\n",
      ),
    });
    const { out } = await p.run("import", "--dry-run");
    for (const key of dropped)
      expect(out).toContain(
        `! .claude/agents/fancy.md: ${key} has no place in a Nodrail Agent`,
      );
    expect(out).toContain(
      "permissionMode has no place in a Nodrail Agent: what an agent may do is your policy's to decide",
    );
    expect(out).toContain(
      "hooks has no place in a Nodrail Agent: an agent's own hooks aren't carried",
    );
    // maxTurns has a place: it is carried, not named as lost.
    expect(out).not.toContain("maxTurns has no place");
    expect((await p.run("import", "--yes")).code).toBe(0);
    expect(p.read("agents/agents.yaml")).toContain("maxTurns: 3");
  });

  test("an MCP server no agent's tools name isn't carried, and says how to add it", async () => {
    const p = project({
      ".claude/agents/a.md": agent("name: a\ndescription: A.", "A.\n"),
      ".mcp.json": JSON.stringify({
        mcpServers: { db: { command: "db-mcp", env: { KEY: "sk-literal" } } },
      }),
    });
    const { out } = await p.run("import", "--dry-run");
    expect(out).toContain("server db isn't carried");
    expect(out).toContain(
      "KEY had a value written in; Nodrail never copies one",
    );
    expect(out).not.toContain("sk-literal");
  });
});

describe("nodrail import, from anywhere it is pointed", () => {
  const outside = () => mkdtempSync(join(tmpdir(), "nodrail-agents-"));

  test("a folder outside the project: files are copied in, never referenced out", async () => {
    const elsewhere = outside();
    mkdirSync(join(elsewhere, "nested"));
    writeFileSync(
      join(elsewhere, "nested/helper.md"),
      agent("name: helper\ndescription: Helps.", "Help.\n"),
    );
    const skills = outside();
    mkdirSync(join(skills, "style"));
    writeFileSync(
      join(skills, "style/SKILL.md"),
      "---\nname: style\ndescription: s\n---\n",
    );
    writeFileSync(
      join(elsewhere, "nested/styled.md"),
      agent("name: styled\ndescription: Styled.\nskills: [style]", "Style.\n"),
    );
    const p = project({});
    const { code, out } = await p.run(
      "import",
      elsewhere,
      "--skills",
      skills,
      "--into",
      "team",
      "--yes",
    );
    expect(code).toBe(0);
    expect(out).toContain("+ helper");
    expect(p.read("team/helper.md")).toBe("Help.\n");
    expect(p.read("team/skills/style/SKILL.md")).toContain("name: style");
    const resources = p.read("team/agents.yaml");
    expect(resources).not.toContain(elsewhere);
    expect(parse(p.read("nodrail.yaml")).resources).toBe("./team/agents.yaml");
    expect(existsSync(join(p.cwd, ".nodrail/adopted.json"))).toBe(false);
  });

  test("a glob picks the files it matches", async () => {
    const elsewhere = outside();
    mkdirSync(join(elsewhere, "a/b"), { recursive: true });
    writeFileSync(
      join(elsewhere, "a/b/one.md"),
      agent("name: one\ndescription: 1.", "1\n"),
    );
    writeFileSync(
      join(elsewhere, "a/two.md"),
      agent("name: two\ndescription: 2.", "2\n"),
    );
    writeFileSync(join(elsewhere, "a/notes.txt"), "not an agent");
    const p = project({});
    const { out } = await p.run(
      "import",
      "--agents",
      `${elsewhere}/**/o*.md`,
      "--dry-run",
    );
    expect(out).toContain("+ one");
    expect(out).not.toContain("+ two");
  });

  test("two agents of one name from two sources stop it, naming both files", async () => {
    const elsewhere = outside();
    writeFileSync(
      join(elsewhere, "reviewer.md"),
      agent("name: reviewer\ndescription: Other.", "Other.\n"),
    );
    const p = project({
      ".claude/agents/reviewer.md": CLAUDE_SETUP[".claude/agents/reviewer.md"]!,
    });
    const { code, out } = await p.run("import", elsewhere, "--yes");
    expect(code).toBe(1);
    expect(out).toContain(
      `Two Claude Code agents are named reviewer: .claude/agents/reviewer.md and ${join(elsewhere, "reviewer.md")}`,
    );
    expect(existsSync(join(p.cwd, "nodrail.yaml"))).toBe(false);
  });

  test.skipIf(!canLink)(
    "a link that leads outside the project or the pointed folder is skipped and never read, also with --follow-links",
    async () => {
      const secret = outside();
      writeFileSync(
        join(secret, "private.md"),
        agent("name: private\ndescription: p", "secret\n"),
      );
      const elsewhere = outside();
      symlinkSync(join(secret, "private.md"), join(elsewhere, "linked.md"));
      const p = project({});
      const { code, out, err } = await p.run("import", elsewhere, "--dry-run");
      expect(code).toBe(1);
      expect(out).toContain(
        `- ${join(elsewhere, "linked.md")} is a link to ${linkForm(join(secret, "private.md"))}, which leads outside the project and the folder import was pointed at; nodrail import reads only inside them`,
      );
      expect(out).not.toContain("--follow-links");
      expect(out).toContain("No agents found to import.");
      expect(`${out}${err}`).not.toContain("secret\n");
      const followed = await p.run(
        "import",
        elsewhere,
        "--follow-links",
        "--dry-run",
      );
      // It follows only a host's own agent links, not a pointed folder's.
      expect(followed.code).toBe(1);
      expect(followed.out).toContain("No agents found to import.");
      const linkedFolder = outside();
      symlinkSync(secret, join(linkedFolder, "agents"));
      const folder = await p.run(
        "import",
        join(linkedFolder, "agents"),
        "--dry-run",
      );
      expect(folder.code).toBe(1);
      // Named itself, a link that leads out stops the import.
      expect(folder.err).toContain(
        `${join(linkedFolder, "agents")} is a link to ${linkForm(secret)}, which leads outside the project; nodrail import reads only inside it`,
      );
    },
  );

  test("--user reads the person's own agents and skills, and copies them in", async () => {
    const p = project({});
    const home = p.home;
    mkdirSync(join(home, ".claude/agents"), { recursive: true });
    writeFileSync(
      join(home, ".claude/agents/mine.md"),
      agent("name: mine\ndescription: Mine.\nskills: [habits]", "Mine.\n"),
    );
    mkdirSync(join(home, ".claude/skills/habits"), { recursive: true });
    writeFileSync(
      join(home, ".claude/skills/habits/SKILL.md"),
      "---\nname: habits\ndescription: h\n---\n",
    );
    mkdirSync(join(home, ".codex/agents"), { recursive: true });
    writeFileSync(
      join(home, ".codex/agents/helper.toml"),
      'name = "helper"\ndescription = "Helps."\ndeveloper_instructions = "Help."\n',
    );
    const without = await p.run("import", "--dry-run");
    expect(without.out).not.toContain("mine");
    const { code, out } = await p.run("import", "--user", "--yes");
    expect(code).toBe(0);
    expect(out).toContain("+ mine    from ~/.claude/agents/mine.md");
    expect(out).toContain("+ helper  from ~/.codex/agents/helper.toml");
    expect(p.read("agents/skills/habits/SKILL.md")).toContain("habits");
    // The person's own files are read, never taken over.
    expect(existsSync(join(p.cwd, ".nodrail/adopted.json"))).toBe(false);
  });
});

/** The same team set up by hand on all three hosts, as a person would. */
const ALL_HOSTS: Record<string, string> = {
  ".claude/agents/reviewer.md": agent(
    "name: reviewer\ndescription: Reviews diffs.\ntools: Read, Grep\nmodel: gpt-6\neffort: high",
    "You review diffs.\n",
  ),
  ".codex/agents/reviewer.toml":
    'name = "reviewer"\ndescription = "Reviews diffs."\ndeveloper_instructions = "You review diffs.\\n"\nmodel = "gpt-6"\nmodel_reasoning_effort = "high"\n',
  ".github/agents/reviewer.agent.md": agent(
    "name: reviewer\ndescription: Reviews diffs.\ntools: [Read, grep]",
    "You review diffs.\n",
  ),
  ".codex/agents/fixer.toml":
    'name = "fixer"\ndescription = "Fixes bugs."\ndeveloper_instructions = """\nYou fix bugs.\n"""\nsandbox_mode = "workspace-write"\n',
  ".github/agents/fixer.agent.md": agent(
    "name: fixer\ndescription: Fixes bugs.",
    "You fix bugs.\n",
  ),
  "AGENTS.md": "Codex notes.\n",
  ".github/copilot-instructions.md": "Copilot notes.\n",
};

/**
 * A setup shaped like a real one: the agents live in skills/agents beside
 * notes, an archive and a nested folder, and .claude/agents holds links to
 * them; .claude/skills links to a skill kept in skills/.
 */
const LINKED_SETUP: Record<string, string> = {
  "skills/agents/reviewer.md": agent(
    "name: reviewer\ndescription: Reviews a diff.\ntools: Read, Grep\neffort: high\nskills: [checklist]",
    "You review diffs.\n",
  ),
  "skills/agents/writer.md": agent(
    "name: writer\ndescription: Writes docs.\nmodel: sonnet",
    "You write docs.\n",
  ),
  "skills/agents/modes/checker.md": agent(
    "name: checker\ndescription: Checks definitions.\ndisallowedTools: Write",
    "You check.\n",
  ),
  "skills/agents/lessons.md": "# Lessons\n\nWhat we learned.\n",
  "skills/agents/archive/old-notes.md":
    "---\ntitle: Old notes\ntags: [archive]\n---\nOld.\n",
  "skills/agents/refs/nested/glossary.md": "Terms.\n",
  "skills/checklist/SKILL.md":
    "---\nname: checklist\ndescription: The checklist.\n---\nCheck.\n",
};

const LINKS: [string, string][] = [
  [".claude/agents/reviewer.md", "../../skills/agents/reviewer.md"],
  [".claude/agents/writer.md", "../../skills/agents/writer.md"],
  [".claude/agents/checker.md", "../../skills/agents/modes/checker.md"],
  [".claude/skills/checklist", "../../skills/checklist"],
];

function linkedProject(links = true) {
  const p = project(LINKED_SETUP);
  if (links) {
    mkdirSync(join(p.cwd, ".claude/agents"), { recursive: true });
    mkdirSync(join(p.cwd, ".claude/skills"), { recursive: true });
    for (const [path, target] of LINKS) symlinkSync(target, join(p.cwd, path));
  }
  return p;
}

const AGENTS = ["checker", "reviewer", "writer"];

describe.skipIf(!canLink)("nodrail import, with links and notes", () => {
  test("follows links inside the project: the agents come through, the links stay", async () => {
    const p = linkedProject();
    const before = filesUnder(p.cwd);
    const { code, out } = await p.run("import", "--copy", "--yes");
    expect(code).toBe(0);
    for (const name of AGENTS)
      expect(out).toMatch(
        new RegExp(`\\+ ${name}\\s+from \\.claude/agents/${name}\\.md`),
      );
    expect(out).toContain("+ checklist");
    expect(out).toContain(
      ".claude/agents/reviewer.md is a link to skills/agents/reviewer.md: apply replaces the link with the file it writes, and nodrail destroy puts the link back. Edit skills/agents/reviewer.md, not .claude/agents/reviewer.md",
    );
    expect(out).toContain(".claude/skills/checklist: reached through a link");
    expect(out).not.toContain("Can't carry over");
    expect(out).not.toContain("Skipped");
    // The links are still links, and what they lead to is as it was.
    for (const [path, target] of LINKS)
      expect(linkText(join(p.cwd, path))).toBe(target);
    for (const [path, content] of Object.entries(before))
      expect(readFileSync(join(p.cwd, path)).equals(content), path).toBe(true);
    // Each agent link is taken over as a link; the linked skill folder,
    // which apply would write through, isn't.
    const adopted = JSON.parse(p.read(".nodrail/adopted.json")) as {
      files: Record<string, { link?: string }>;
    };
    expect(adopted.files[".claude/agents/reviewer.md"]?.link).toBe(
      "../../skills/agents/reviewer.md",
    );
    expect(Object.keys(adopted.files).sort()).toEqual(
      AGENTS.map((name) => `.claude/agents/${name}.md`),
    );
    expect(p.read("agents/reviewer.md")).toBe("You review diffs.\n");
  });

  test("pointed at the mixed folder, it imports the same agents and lists the notes it skipped", async () => {
    const linked = linkedProject();
    expect((await linked.run("import", "--copy", "--yes")).code).toBe(0);
    const plain = linkedProject(false);
    const { code, out } = await plain.run(
      "import",
      "--copy",
      "skills/agents",
      "--skills",
      "skills/checklist",
      "--yes",
    );
    expect(code).toBe(0);
    expect(out).toContain("Skipped");
    expect(out).toContain("- skills/agents/lessons.md: no frontmatter");
    expect(out).toContain(
      "- skills/agents/archive/old-notes.md: its frontmatter has neither a name nor a description",
    );
    expect(out).toContain("- skills/agents/refs/nested/glossary.md");
    // Files the host doesn't read aren't seen twice by it.
    expect(out).not.toContain("would see both");
    expect(plain.read("agents/agents.yaml")).toBe(
      linked.read("agents/agents.yaml"),
    );
    for (const name of AGENTS)
      expect(plain.read(`agents/${name}.md`)).toBe(
        linked.read(`agents/${name}.md`),
      );
    // With the links there too, each file is read once: no duplicates.
    const both = linkedProject();
    const again = await both.run("import", "skills/agents", "--dry-run");
    expect(again.code).toBe(0);
    expect(again.out).not.toContain("Two Claude Code agents");
    expect(again.out).toContain(`Agents (${AGENTS.length})`);
  });

  test("--strict refuses files it skipped; a broken agent frontmatter stops it, naming the file; a note's is skipped", async () => {
    const p = linkedProject(false);
    const strict = await p.run("import", "skills/agents", "--strict", "--yes");
    expect(strict.code).toBe(1);
    expect(strict.out).toContain(
      "--strict: 3 files were skipped (above). Point import at the agent files alone.",
    );
    expect(existsSync(join(p.cwd, "nodrail.yaml"))).toBe(false);
    writeFileSync(
      join(p.cwd, "skills/agents/broken.md"),
      "---\nname: [broken\n---\nBody.\n",
    );
    const broken = await p.run("import", "skills/agents", "--yes");
    expect(broken.code).toBe(1);
    expect(broken.out).toContain(
      "skills/agents/broken.md: its frontmatter isn't valid YAML",
    );
    // Unreadable frontmatter that names no agent, and a file over 1 MB,
    // are listed and skipped: only --strict stops on them.
    const notes = linkedProject(false);
    writeFileSync(
      join(notes.cwd, "skills/agents/draft.md"),
      "---\ntitle: [draft\n---\nNotes.\n",
    );
    writeFileSync(
      join(notes.cwd, "skills/agents/huge.md"),
      agent("name: huge\ndescription: h", "x".repeat(1_000_001)),
    );
    const skipped = await notes.run("import", "skills/agents", "--dry-run");
    expect(skipped.code).toBe(0);
    expect(skipped.out).toContain(
      "- skills/agents/draft.md: its frontmatter can't be read, and has no name or description",
    );
    expect(skipped.out).toContain(
      "- skills/agents/huge.md is over 1 MB, more than an agent or skill file",
    );
    const strictNotes = await notes.run(
      "import",
      "skills/agents",
      "--strict",
      "--dry-run",
    );
    expect(strictNotes.code).toBe(1);
    expect(strictNotes.out).toContain("--strict: 5 files were skipped (above)");
  });

  test("skips a link that leads out, round in a loop, nowhere, or to something that isn't a file or folder, and goes on", async () => {
    const secret = mkdtempSync(join(tmpdir(), "nodrail-secret-"));
    writeFileSync(
      join(secret, "private.md"),
      agent("name: private\ndescription: p", "secret\n"),
    );
    const cases: [string, (cwd: string) => void, string][] = [
      [
        "escape",
        (cwd) =>
          symlinkSync(
            join(secret, "private.md"),
            join(cwd, ".claude/agents/out.md"),
          ),
        `.claude/agents/out.md is a link to ${linkForm(join(secret, "private.md"))}, which leads outside the project; nodrail import reads only inside it. To read it where it leads, run nodrail import --follow-links`,
      ],
      [
        "loop",
        (cwd) => {
          symlinkSync("b.md", join(cwd, ".claude/agents/a.md"));
          symlinkSync("a.md", join(cwd, ".claude/agents/b.md"));
        },
        ".claude/agents/a.md is a link to b.md, which leads round in a loop",
      ],
      [
        "dangling",
        (cwd) => symlinkSync("missing.md", join(cwd, ".claude/agents/gone.md")),
        ".claude/agents/gone.md is a link to missing.md, which leads where nothing is. Fix or remove the link",
      ],
      [
        "folder loop",
        (cwd) => symlinkSync("..", join(cwd, ".claude/agents/up")),
        ".claude/agents/up/agents leads back to .claude/agents, a folder already read: a link loop",
      ],
    ];
    if (!windows)
      cases.push(
        [
          "special file",
          (cwd) => {
            expect(spawnSync("mkfifo", [join(cwd, "skills/pipe")]).status).toBe(
              0,
            );
            symlinkSync(
              "../../skills/pipe",
              join(cwd, ".claude/agents/pipe.md"),
            );
          },
          ".claude/agents/pipe.md is a link to ../../skills/pipe, which is neither a regular file nor a folder",
        ],
        [
          "special file itself",
          (cwd) =>
            expect(
              spawnSync("mkfifo", [join(cwd, ".claude/agents/fifo.md")]).status,
            ).toBe(0),
          ".claude/agents/fifo.md is neither a regular file nor a folder",
        ],
        [
          // A device is never read, and --follow-links wouldn't read it.
          "device",
          (cwd) =>
            symlinkSync("/dev/null", join(cwd, ".claude/agents/null.md")),
          ".claude/agents/null.md is a link to /dev/null, which leads outside the project; nodrail import reads only inside it\n",
        ],
      );
    for (const [name, make, message] of cases) {
      const p = linkedProject(false);
      mkdirSync(join(p.cwd, ".claude/agents"), { recursive: true });
      writeFileSync(
        join(p.cwd, ".claude/agents/lead.md"),
        agent("name: lead\ndescription: Leads.", "You lead.\n"),
      );
      make(p.cwd);
      const { code, out, err } = await p.run("import", "--dry-run");
      expect(code, name).toBe(0);
      expect(out, name).toContain(`- ${message}`);
      // --follow-links reads an agent's own link out, and none of the rest.
      const followed = await p.run("import", "--follow-links", "--dry-run");
      if (name === "escape")
        expect(followed.out).toContain("< .claude/agents/out.md, from ");
      else {
        expect(followed.out, name).toContain(`- ${message}`);
        expect(followed.out, name).not.toContain("Read from outside");
      }
      expect(out, name).toMatch(/\+ lead\s+from \.claude\/agents\/lead\.md/);
      expect(`${out}${err}`, name).not.toContain("secret\n");
      const strict = await p.run("import", "--strict", "--dry-run");
      expect(strict.code, name).toBe(1);
    }
  });

  test("plan right after import replaces each agent link, never writes through the linked skill folder, and the agents read the same", async () => {
    const p = linkedProject();
    expect((await p.run("import", "--copy", "--yes")).code).toBe(0);
    expect((await p.run("add", "@nodrail/read-only")).code).toBe(0);
    const plan = planFor(p, "claude-code");
    const steps = new Map(plan.steps.map((step) => [step.path, step]));
    for (const name of AGENTS) {
      const step = steps.get(`.claude/agents/${name}.md`)!;
      expect(step.action).toBe("update");
      expect(step.why).toContain(
        "with this file, which nodrail destroy puts back as a link",
      );
    }
    expect(steps.get(".claude/skills/checklist/SKILL.md")?.action).toBe(
      "conflict",
    );
    // Nothing else of the person's is touched, and nothing under skills/.
    expect(
      plan.steps.filter(
        (step) =>
          step.path.startsWith("skills/") ||
          (step.action === "conflict" &&
            !step.why.includes("goes through a link")),
      ),
    ).toEqual([]);
    for (const [path, target] of LINKS)
      expect(linkText(join(p.cwd, path))).toBe(target);
    // What apply would write for each agent says what the linked file says.
    for (const name of AGENTS) {
      const source =
        LINKED_SETUP[
          name === "checker"
            ? "skills/agents/modes/checker.md"
            : `skills/agents/${name}.md`
        ]!;
      const was = readAgent(source);
      const now = readAgent(
        plan.files
          .find((file) => file.path === `.claude/agents/${name}.md`)!
          .content.toString(),
      );
      expect(now.body).toBe(was.body);
      for (const key of Object.keys(was.front))
        expect(
          key === "tools" || key === "disallowedTools"
            ? tools(now.front[key])
            : now.front[key],
          `${name}.${key}`,
        ).toEqual(
          key === "tools" || key === "disallowedTools"
            ? tools(was.front[key])
            : was.front[key],
        );
    }
  });
});

/**
 * An adopter's layout: `.claude/agents/*.md` are links into agents kept in
 * a sibling folder outside the project, beside a plain agent, a note with
 * no frontmatter and one whose frontmatter isn't valid YAML.
 */
const SHARED: Record<string, string> = {
  "agents/dev.md": agent(
    "name: dev\ndescription: Builds the change.\ntools: Read, Edit, Bash",
    "You build.\n",
  ),
  "agents/qa.md": agent(
    "name: qa\ndescription: Tests the change.\ntools: Read, Bash",
    "You test.\n",
  ),
};
const LINKED = ["dev", "qa"];

function siblingProject() {
  const shared = mkdtempSync(join(tmpdir(), "nodrail-shared-"));
  for (const [path, text] of Object.entries(SHARED)) {
    mkdirSync(dirname(join(shared, path)), { recursive: true });
    writeFileSync(join(shared, path), text);
  }
  const p = project({
    ".claude/agents/lead.md": agent(
      "name: lead\ndescription: Leads.",
      "You lead.\n",
    ),
    ".claude/agents/NOTES.md": "# Notes\n\nHow we work.\n",
    ".claude/agents/draft.md": "---\ntitle: [draft\n---\nNot yet.\n",
  });
  const links: Record<string, string> = {};
  for (const name of LINKED) {
    const path = `.claude/agents/${name}.md`;
    // As every system reads it back: `/`-separated.
    links[path] = relative(
      join(p.cwd, ".claude/agents"),
      join(shared, `agents/${name}.md`),
    )
      .split(sep)
      .join("/");
    symlinkSync(links[path], join(p.cwd, path));
  }
  /** Each shared file as it is now. */
  const sharedNow = () =>
    Object.fromEntries(
      Object.keys(SHARED).map((path) => [
        path,
        readFileSync(join(shared, path), "utf8"),
      ]),
    );
  const linksNow = () =>
    Object.fromEntries(
      Object.keys(links).map((path) => [path, linkText(join(p.cwd, path))]),
    );
  return { p, shared, links, sharedNow, linksNow };
}

/** The import's record and its copies, as they are now. */
const nodrailFiles = (root: string) =>
  Object.fromEntries(
    Object.entries(filesUnder(root))
      .filter(([path]) => path.startsWith(".nodrail/adopted"))
      .map(([path, content]) => [path, content.toString("utf8")]),
  );

/** Imports the sibling project, following links, and adds a policy. */
async function adopted(writeThrough: boolean) {
  const sibling = siblingProject();
  const { p } = sibling;
  expect((await p.run("import", "--follow-links", "--yes")).code).toBe(0);
  expect((await p.run("add", "@nodrail/read-only")).code).toBe(0);
  if (writeThrough) {
    setLinks(p, "write-through");
    expect((await p.run("policy", "lock")).code).toBe(0);
  }
  return sibling;
}

/** The imported Team without qa, locked. */
async function withoutQa(p: ReturnType<typeof project>) {
  const resources = p
    .read("agents/agents.yaml")
    .split("---\n")
    .filter((doc) => !doc.includes("name: qa\n"))
    .join("---\n")
    .replace("    - qa\n", "");
  writeFileSync(join(p.cwd, "agents/agents.yaml"), resources);
  expect((await p.run("policy", "lock")).code).toBe(0);
}

/** nodrail.yaml with `links:` set, or taken out. */
function setLinks(p: ReturnType<typeof project>, links: string | null) {
  const manifest = p.read("nodrail.yaml").replace(/^links: .*\n/m, "");
  writeFileSync(
    join(p.cwd, "nodrail.yaml"),
    links === null ? manifest : `${manifest}links: ${links}\n`,
  );
}

describe.skipIf(!canLink)(
  "nodrail import and apply, with agents linked from a sibling folder",
  () => {
    test("--follow-links reads external agent files in Codex and Copilot host folders", async () => {
      const sibling = mkdtempSync(join(tmpdir(), "nodrail-host-links-"));
      const p = project({});
      const external = {
        codex: join(sibling, "codex", "analyst.toml"),
        copilot: join(sibling, "copilot", "translator.agent.md"),
      };
      mkdirSync(dirname(external.codex), { recursive: true });
      mkdirSync(dirname(external.copilot), { recursive: true });
      writeFileSync(
        external.codex,
        `name = "analyst"
description = "Finds evidence."
developer_instructions = "Inspect the source."
`,
      );
      writeFileSync(
        external.copilot,
        agent(
          `name: translator
description: Translates content.`,
          "Keep the meaning.",
        ),
      );
      mkdirSync(join(p.cwd, ".codex", "agents"), { recursive: true });
      mkdirSync(join(p.cwd, ".github", "agents"), { recursive: true });
      symlinkSync(
        relative(join(p.cwd, ".codex", "agents"), external.codex),
        join(p.cwd, ".codex", "agents", "analyst.toml"),
      );
      symlinkSync(
        relative(join(p.cwd, ".github", "agents"), external.copilot),
        join(p.cwd, ".github", "agents", "translator.agent.md"),
      );

      const { code, out } = await p.run(
        "import",
        "--follow-links",
        "--dry-run",
      );

      expect(code).toBe(0);
      expect(out).toContain("+ analyst");
      expect(out).toContain("+ translator");
      expect(out).toContain("Read from outside the project");
      expect(out).toContain(".codex/agents/analyst.toml");
      expect(out).toContain(".github/agents/translator.agent.md");
      expect(
        readlinkSync(join(p.cwd, ".codex", "agents", "analyst.toml")),
      ).toBe(relative(join(p.cwd, ".codex", "agents"), external.codex));
      expect(
        readlinkSync(join(p.cwd, ".github", "agents", "translator.agent.md")),
      ).toBe(relative(join(p.cwd, ".github", "agents"), external.copilot));
    });

    test("without --follow-links, each link out is skipped with a hint, and the rest comes through", async () => {
      const { p, links } = siblingProject();
      const { code, out } = await p.run("import", "--dry-run");
      expect(code).toBe(0);
      expect(out).toMatch(/\+ lead\s+from \.claude\/agents\/lead\.md/);
      for (const [path, target] of Object.entries(links))
        expect(out).toContain(
          `- ${path} is a link to ${target}, which leads outside the project; nodrail import reads only inside it. To read it where it leads, run nodrail import --follow-links`,
        );
      expect(out).toContain("- .claude/agents/NOTES.md: no frontmatter");
      expect(out).toContain(
        "- .claude/agents/draft.md: its frontmatter can't be read, and has no name or description",
      );
      expect(out).not.toContain("You build.");
      const strict = await p.run("import", "--strict", "--dry-run");
      expect(strict.code).toBe(1);
      expect(strict.out).toContain("--strict: 4 files were skipped (above)");
    });

    test("--follow-links reads each where it leads, read only, and takes the links over", async () => {
      const { p, links, sharedNow, linksNow } = siblingProject();
      const { code, out } = await p.run("import", "--follow-links", "--yes");
      expect(code).toBe(0);
      for (const name of [...LINKED, "lead"])
        expect(out).toMatch(
          new RegExp(`\\+ ${name}\\s+from \\.claude/agents/${name}\\.md`),
        );
      expect(out).toMatch(
        /\.claude\/agents\/dev\.md is a link to \S+\/agents\/dev\.md, outside the project, read with --follow-links: apply replaces the link/,
      );
      expect(out).toContain("- .claude/agents/NOTES.md: no frontmatter");
      expect(out).not.toContain("To read it where it leads");
      // Each file read from outside the project is listed as such.
      expect(out).toMatch(
        /Read from outside the project\n {2}< \.claude\/agents\/dev\.md, from \S+\/agents\/dev\.md\n {2}< \.claude\/agents\/qa\.md, from /,
      );
      // Copied in; the links and what they lead to are as they were.
      expect(p.read("agents/dev.md")).toBe("You build.\n");
      expect(sharedNow()).toEqual(SHARED);
      expect(linksNow()).toEqual(links);
      const record = JSON.parse(p.read(".nodrail/adopted.json")) as {
        adopted: number;
        files: Record<string, { link?: string; real?: string }>;
      };
      // A link out makes it version 2: an older nodrail must not read it.
      expect(record.adopted).toBe(2);
      for (const name of LINKED)
        expect(record.files[`.claude/agents/${name}.md`]).toMatchObject({
          link: links[`.claude/agents/${name}.md`],
          real: expect.stringMatching(
            new RegExp(`^\\.\\./nodrail-shared-[^/]+/agents/${name}\\.md$`),
          ),
        });
    });

    test.skipIf(windows)(
      "beside followed agent links, a link to a device is skipped, saying only the project is read",
      async () => {
        const { p } = siblingProject();
        symlinkSync("/dev/null", join(p.cwd, ".claude/agents/null.md"));
        const { out } = await p.run("import", "--follow-links", "--dry-run");
        expect(out).toContain(
          "- .claude/agents/null.md is a link to /dev/null, which leads outside the project; nodrail import reads only inside it\n",
        );
        expect(out).not.toContain("pointed at");
      },
    );

    test("a write through a link that fails partway is finished by the next run, and destroy puts the original back", async () => {
      const { p, shared, links, sharedNow, linksNow } = await adopted(true);
      // The write fails, and so does finishing it before the run ends.
      Object.assign(failing, { write: "You build.", times: 2 });
      const failed = await p.run("apply", "--yes");
      expect(failed.code).toBe(1);
      expect(failed.err).toContain("failed partway");
      expect(failed.err).toContain(
        "The file's content from before import is in .nodrail/adopted/.claude/agents/dev.md",
      );
      // Truncated, then the write failed: half written until the next run.
      expect(readFileSync(join(shared, "agents/dev.md"), "utf8")).toBe("");
      expect(p.read(".nodrail/adopted/.claude/agents/dev.md")).toBe(
        SHARED["agents/dev.md"],
      );
      const again = await p.run("apply", "--yes");
      expect(again.err).toBe("");
      expect(again.code).toBe(0);
      expect(
        readAgent(readFileSync(join(shared, "agents/dev.md"), "utf8")).body,
      ).toBe("You build.\n");
      expect((await p.run("destroy", "--yes")).code).toBe(0);
      expect(sharedNow()).toEqual(SHARED);
      expect(linksNow()).toEqual(links);
    });

    test("by default apply replaces each link, destroy puts the link back, and apply replaces it again", async () => {
      const { p, links, sharedNow, linksNow } = await adopted(false);
      const lead = p.read(".claude/agents/lead.md");
      const imported = nodrailFiles(p.cwd);
      for (const round of [1, 2]) {
        const applied = await p.run("apply", "--yes");
        expect(applied.err, `round ${round}`).toBe("");
        expect(applied.code).toBe(0);
        for (const name of LINKED) {
          const path = join(p.cwd, `.claude/agents/${name}.md`);
          expect(() => readlinkSync(path)).toThrow();
          expect(opened(path).text).toContain(`name: ${name}\n`);
        }
        expect(sharedNow()).toEqual(SHARED);
        expect((await p.run("destroy", "--yes")).code).toBe(0);
        expect(linksNow()).toEqual(links);
        expect(sharedNow()).toEqual(SHARED);
        expect(p.read(".claude/agents/lead.md")).toBe(lead);
        expect(nodrailFiles(p.cwd)).toEqual(imported);
      }
    });

    test("links: write-through writes through each link to its file; destroy puts that file's content back and keeps the links", async () => {
      const { p, links, shared, sharedNow, linksNow } = await adopted(true);
      const imported = nodrailFiles(p.cwd);
      const plan = planFor(p, "claude-code");
      for (const name of LINKED) {
        const step = plan.steps.find(
          (each) => each.path === `.claude/agents/${name}.md`,
        )!;
        expect(step.action).toBe("update");
        expect(step.through).toMatch(/^\.\.\/nodrail-shared-/);
        expect(step.why).toContain(
          `writes through your link to ${step.through}, whose content nodrail destroy puts back`,
        );
      }
      const applied = await p.run("apply", "--yes");
      expect(applied.err).toBe("");
      expect(applied.code).toBe(0);
      expect(linksNow()).toEqual(links);
      for (const name of LINKED) {
        const written = plan.files.find(
          (file) => file.path === `.claude/agents/${name}.md`,
        )!.content;
        expect(readFileSync(join(shared, `agents/${name}.md`))).toEqual(
          written,
        );
        expect(p.read(`.nodrail/adopted/.claude/agents/${name}.md`)).toBe(
          SHARED[`agents/${name}.md`],
        );
      }
      const written = sharedNow();
      // Again: nothing to change, and the copies stay as they were.
      const again = planFor(p, "claude-code");
      expect(
        again.steps.find((step) => step.path === ".claude/agents/dev.md")
          ?.action,
      ).toBe("keep");
      expect((await p.run("apply", "--yes")).code).toBe(0);
      expect(sharedNow()).toEqual(written);
      // Replacing the links now would leave their files as nodrail wrote
      // them: a conflict, until write-through is back.
      setLinks(p, null);
      expect(
        planFor(p, "claude-code").steps.find(
          (step) => step.path === ".claude/agents/dev.md",
        ),
      ).toMatchObject({
        action: "conflict",
        why: expect.stringContaining("nodrail wrote through your link"),
      });
      setLinks(p, "write-through");
      const destroyed = await p.run("destroy", "--yes");
      expect(destroyed.err).toBe("");
      expect(destroyed.code).toBe(0);
      expect(destroyed.out).toContain("put back; your link stays");
      expect(sharedNow()).toEqual(SHARED);
      expect(linksNow()).toEqual(links);
      expect(nodrailFiles(p.cwd)).toEqual(imported);
      // Set up again: written through once more, then put back once more.
      const reapplied = await p.run("apply", "--yes");
      expect(reapplied.err).toBe("");
      expect(reapplied.code).toBe(0);
      expect(sharedNow()).toEqual(written);
      expect((await p.run("destroy", "--yes")).code).toBe(0);
      expect(sharedNow()).toEqual(SHARED);
      expect(nodrailFiles(p.cwd)).toEqual(imported);
    });

    test("an agent that leaves the team gets its file's content back, and its link stays", async () => {
      const { p, links, shared, sharedNow, linksNow } = await adopted(true);
      expect((await p.run("apply", "--yes")).code).toBe(0);
      await withoutQa(p);
      expect(
        planFor(p, "claude-code").steps.find(
          (step) => step.path === ".claude/agents/qa.md",
        ),
      ).toMatchObject({
        action: "update",
        why: expect.stringContaining("no longer needed: the content"),
      });
      const applied = await p.run("apply", "--yes");
      expect(applied.err).toBe("");
      expect(readFileSync(join(shared, "agents/qa.md"), "utf8")).toBe(
        SHARED["agents/qa.md"],
      );
      expect(
        existsSync(join(p.cwd, ".nodrail/adopted/.claude/agents/qa.md")),
      ).toBe(false);
      expect(linksNow()).toEqual(links);
      expect((await p.run("destroy", "--yes")).code).toBe(0);
      expect(sharedNow()).toEqual(SHARED);
      expect(linksNow()).toEqual(links);
    });

    test("an agent that leaves the team with no copy kept: its link stays, and nodrail lets go of it", async () => {
      const { p, links, shared, linksNow } = await adopted(true);
      expect((await p.run("apply", "--yes")).code).toBe(0);
      const written = readFileSync(join(shared, "agents/qa.md"), "utf8");
      rmSync(join(p.cwd, ".nodrail/adopted/.claude/agents/qa.md"));
      await withoutQa(p);
      expect(
        planFor(p, "claude-code").steps.find(
          (step) => step.path === ".claude/agents/qa.md",
        ),
      ).toMatchObject({
        action: "update",
        why: expect.stringContaining("stay as they are, and nodrail lets go"),
      });
      const applied = await p.run("apply", "--yes");
      expect(applied.err).toBe("");
      expect(applied.code).toBe(0);
      expect(linksNow()).toEqual(links);
      expect(readFileSync(join(shared, "agents/qa.md"), "utf8")).toBe(written);
      const record = JSON.parse(p.read(".nodrail/adopted.json")) as {
        files: Record<string, unknown>;
      };
      expect(Object.keys(record.files)).not.toContain(".claude/agents/qa.md");
      expect((await p.run("destroy", "--yes")).code).toBe(0);
      expect(linksNow()).toEqual(links);
      expect(readFileSync(join(shared, "agents/dev.md"), "utf8")).toBe(
        SHARED["agents/dev.md"],
      );
    });

    test("destroy keeps a file edited after apply wrote through its link, with its copy", async () => {
      const { p, links, shared, linksNow } = await adopted(true);
      expect((await p.run("apply", "--yes")).code).toBe(0);
      const { ino } = opened(join(shared, "agents/dev.md"));
      writeFileSync(join(shared, "agents/dev.md"), "edited by me\n");
      const destroyed = await p.run("destroy", "--yes");
      expect(destroyed.out).toContain("was edited since nodrail wrote through");
      // Written in place: the same file, never one renamed over it.
      expect(opened(join(shared, "agents/dev.md"))).toEqual({
        ino,
        text: "edited by me\n",
      });
      expect(p.read(".nodrail/adopted/.claude/agents/dev.md")).toBe(
        SHARED["agents/dev.md"],
      );
      expect(readFileSync(join(shared, "agents/qa.md"), "utf8")).toBe(
        SHARED["agents/qa.md"],
      );
      expect(linksNow()).toEqual(links);
    });

    test("write-through needs the file to be writable", async () => {
      if (process.getuid?.() === 0) return;
      const { p, shared } = await adopted(true);
      chmodSync(join(shared, "agents/dev.md"), 0o444);
      expect(
        planFor(p, "claude-code").steps.find(
          (step) => step.path === ".claude/agents/dev.md",
        ),
      ).toMatchObject({
        action: "conflict",
        why: expect.stringContaining("isn't writable by you"),
      });
      chmodSync(join(shared, "agents/dev.md"), 0o644);
    });

    test("write-through never writes where a link leads since import", async () => {
      const { p, shared, sharedNow } = await adopted(true);
      // The link reads the same, but now leads to another folder's file.
      const other = mkdtempSync(join(tmpdir(), "nodrail-other-"));
      writeFileSync(join(other, "dev.md"), "mine\n");
      writeFileSync(join(other, "qa.md"), "mine too\n");
      renameSync(join(shared, "agents"), join(shared, "agents-before"));
      symlinkSync(other, join(shared, "agents"));
      const plan = planFor(p, "claude-code");
      expect(
        plan.steps.find((step) => step.path === ".claude/agents/dev.md"),
      ).toMatchObject({
        action: "conflict",
        why: expect.stringMatching(
          /your link now leads to \S+, not to \S+ as when imported; .* Point the link back, or import again with --force to take it over/,
        ),
      });
      expect((await p.run("apply", "--yes")).code).toBe(1);
      expect(readFileSync(join(other, "dev.md"), "utf8")).toBe("mine\n");
      rmSync(join(shared, "agents"));
      renameSync(join(shared, "agents-before"), join(shared, "agents"));
      expect(sharedNow()).toEqual(SHARED);
    });
  },
);

describe.skipIf(!canLink)("nodrail import, with skills that link out", () => {
  const withSkill = (extra: Record<string, string> = {}) =>
    project({
      ".claude/agents/dev.md": agent(
        "name: dev\ndescription: Builds.\nskills: [helper]",
        "You build.\n",
      ),
      ".claude/skills/helper/SKILL.md":
        "---\nname: helper\ndescription: Helps.\n---\nHelp.\n",
      ...extra,
    });

  test("a skill's link out is never read, also with --follow-links, nor applied", async () => {
    const secret = mkdtempSync(join(tmpdir(), "nodrail-secret-"));
    writeFileSync(join(secret, "secret.env"), "TOKEN=planted\n");
    const p = withSkill();
    symlinkSync(
      join(secret, "secret.env"),
      join(p.cwd, ".claude/skills/helper/notes.txt"),
    );
    const { code, out } = await p.run("import", "--follow-links", "--yes");
    expect(code).toBe(0);
    expect(out).toContain(
      `- .claude/skills/helper/notes.txt is a link to ${linkForm(join(secret, "secret.env"))}, which leads outside the project; nodrail import reads only inside it. A skill's files are read only from where the skill is, also with --follow-links`,
    );
    expect(out.split(".claude/skills/helper/notes.txt is a link").length).toBe(
      2,
    );
    expect(out).not.toContain("Read from outside the project");
    expect(out).not.toContain("planted");
    expect((await p.run("add", "@nodrail/read-only")).code).toBe(0);
    expect((await p.run("apply", "--yes")).code).toBe(0);
    for (const [path, content] of Object.entries(filesUnder(p.cwd)))
      if (path !== ".claude/skills/helper/notes.txt")
        expect(content.toString(), path).not.toContain("planted");
  });

  test("a skill file over 1 MB can't be carried over, and is said", async () => {
    const p = withSkill({
      ".claude/skills/helper/big.txt": "x".repeat(1_000_001),
    });
    const { code, out } = await p.run("import", "--dry-run");
    expect(code).toBe(0);
    expect(out).toContain(
      "! .claude/skills/helper/big.txt is over 1 MB, more than an agent or skill file; skill helper is copied without it",
    );
    expect((await p.run("import", "--strict", "--dry-run")).code).toBe(1);
  });
});

describe("a link's target, in one form", () => {
  test("`\\` is a separator only where the system makes it one", () => {
    expect(linkForm("../../skills/a.md")).toBe("../../skills/a.md");
    expect(linkForm("..\\..\\skills\\a.md")).toBe(
      sep === "\\" ? "../../skills/a.md" : "..\\..\\skills\\a.md",
    );
  });

  test.skipIf(!canLink)(
    "a link made either way reads back `/`-separated",
    () => {
      const folder = mkdtempSync(join(tmpdir(), "nodrail-link-"));
      mkdirSync(join(folder, "skills"));
      writeFileSync(join(folder, "skills/a.md"), "a");
      symlinkSync(join("skills", "a.md"), join(folder, "native.md"));
      symlinkSync("skills/a.md", join(folder, "slashed.md"));
      expect(linkText(join(folder, "native.md"))).toBe("skills/a.md");
      expect(linkText(join(folder, "slashed.md"))).toBe("skills/a.md");
    },
  );
});

describe("nodrail import's record", () => {
  test("a record from a newer nodrail is refused by its version, not as damaged", async () => {
    const p = project({
      ".nodrail/adopted.json": JSON.stringify({
        adopted: 3,
        files: {},
        mcpServers: {},
      }),
    });
    expect(() => readAdopted(p.cwd)).toThrow(
      ".nodrail/adopted.json was written by a newer nodrail (version 3). Upgrade nodrail to use it.",
    );
  });
});

describe("nodrail import, across hosts", () => {
  test("the same agent on several hosts becomes one Agent; what each host can't say isn't a conflict", async () => {
    const p = project(ALL_HOSTS);
    const { code, out, err } = await p.run("import", "--yes");
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(out).toContain("Found setup for Claude Code, Codex, Copilot.");
    expect(out).toContain(
      "+ reviewer  from .claude/agents/reviewer.md, .codex/agents/reviewer.toml, .github/agents/reviewer.agent.md",
    );
    expect(out).toContain("= AGENTS.md: Codex keeps reading it");
    expect(out).toContain(
      "= .github/copilot-instructions.md: Copilot keeps reading it",
    );
    expect(out).toContain(
      "! .codex/agents/fixer.toml: sandbox_mode has no place in a Nodrail Agent",
    );
    const spec = (name: string) =>
      p
        .read("agents/agents.yaml")
        .split("\n---\n")
        .map((doc) => parse(doc))
        .find((doc) => doc.metadata.name === name).spec;
    expect(spec("reviewer")).toMatchObject({
      model: "gpt-6",
      effort: "high",
      tools: ["Read", "Grep"],
    });
    expect(parse(p.read("nodrail.yaml")).runtimes).toEqual([
      "claude-code",
      "codex",
      "copilot",
    ]);
  });

  test("a conflict shows both sources and stops, unless --prefer picks one", async () => {
    const files = {
      ...ALL_HOSTS,
      ".codex/agents/reviewer.toml": ALL_HOSTS[
        ".codex/agents/reviewer.toml"
      ]!.replace('"high"', '"low"'),
    };
    const p = project(files);
    const stopped = await p.run("import", "--yes");
    expect(stopped.code).toBe(1);
    expect(stopped.out).toContain(
      "Agent reviewer differs between hosts in effort (.claude/agents/reviewer.md vs .codex/agents/reviewer.toml)",
    );
    const chosen = await p.run("import", "--yes", "--prefer", "codex");
    expect(chosen.code).toBe(0);
    expect(chosen.out).toContain(
      "Agent reviewer: took effort from .codex/agents/reviewer.toml (--prefer codex)",
    );
  });

  test.skipIf(windows)(
    "plan on each host after import conflicts with no file, and rewrites only the agents it took over",
    async () => {
      const p = project(ALL_HOSTS, codexTools());
      expect((await p.run("import", "--yes")).code).toBe(0);
      expect((await p.run("add", "@nodrail/read-only")).code).toBe(0);
      const expected: Record<string, string[]> = {
        "claude-code": [".claude/agents/reviewer.md"],
        codex: [".codex/agents/reviewer.toml", ".codex/agents/fixer.toml"],
        copilot: [
          ".github/agents/reviewer.agent.md",
          ".github/agents/fixer.agent.md",
        ],
      };
      for (const [runtime, paths] of Object.entries(expected)) {
        const plan = planFor(p, runtime);
        expect(
          plan.steps.filter((step) => step.action === "conflict"),
          runtime,
        ).toEqual([]);
        for (const path of paths)
          expect(
            plan.steps.find((step) => step.path === path)?.action,
            path,
          ).toBe("update");
      }
      const codex = planFor(p, "codex");
      const reviewer = parseToml(
        codex.files
          .find((file) => file.path === ".codex/agents/reviewer.toml")!
          .content.toString(),
      );
      expect(reviewer).toMatchObject({
        name: "reviewer",
        model: "gpt-6",
        model_reasoning_effort: "high",
        developer_instructions: "You review diffs.\n",
      });
      expect(codex.notes).toContain(
        "Agent reviewer: Codex can't limit an agent's tools, so tools isn't set there; the policy hook still judges every call.",
      );
      const copilot = planFor(p, "copilot");
      const profile = copilot.files
        .find((file) => file.path === ".github/agents/reviewer.agent.md")!
        .content.toString();
      expect(readAgent(profile).front.tools).toEqual(["Read", "Grep"]);
      expect(copilot.notes).toEqual(
        expect.arrayContaining([
          "Agent reviewer: Copilot has no effort setting, so effort isn't set there; the policy hook still judges every call.",
        ]),
      );
    },
  );

  test("a fixture project on Copilot alone runs plan with its own CLI", async () => {
    const p = project(
      {
        ".github/agents/fixer.agent.md":
          ALL_HOSTS[".github/agents/fixer.agent.md"]!,
      },
      copilotTools(),
    );
    expect((await p.run("import", "--yes")).code).toBe(0);
    expect(parse(p.read("nodrail.yaml")).runtime).toBe("copilot");
  });
});

describe("nodrail import's documented command lines", () => {
  test("each one in the guide and the reference parses", () => {
    const docs = ["docs/import.md", "docs/cli.md"].map((path) =>
      readFileSync(new URL(`../${path}`, import.meta.url), "utf8"),
    );
    const lines = docs.flatMap((text) =>
      [...text.matchAll(/^nodrail (import[^\n#]*)/gm)].map((match) =>
        match[1]!.trim(),
      ),
    );
    expect(lines.length).toBeGreaterThan(6);
    for (const line of lines) {
      const argv = [...line.matchAll(/"([^"]*)"|(\S+)/g)].map(
        (word) => word[1] ?? word[2]!,
      );
      expect(() => checkDocumentedCommand(argv), line).not.toThrow();
    }
    expect(() =>
      checkDocumentedCommand(["import", "--prefer", "gemini"]),
    ).toThrow("--prefer is claude, codex or copilot.");
    expect(() =>
      checkDocumentedCommand(["import", "--into", ".claude/agents"]),
    ).toThrow("hosts and nodrail write there");
    expect(() => checkDocumentedCommand(["import", "--into", "../x"])).toThrow(
      "--into is a folder in the project",
    );
  });
});
