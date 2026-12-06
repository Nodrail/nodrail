import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { parse as parseToml } from "smol-toml";
import {
  codexTools,
  planFor,
  project,
  windows,
} from "./support/setup-project.ts";

/**
 * An Agent read `from` a host agent file, one way: the adopter's shape,
 * Claude Code agents kept in skills/agents beside notes, each linked from
 * .claude/agents, and a skill folder kept in skills/. Ten agents: a Team's
 * start rules grow with the square of its members, and a policy holds at
 * most 500 rules.
 */
const agentFile = (front: string, body: string) =>
  `---\n${front}\n---\n${body}`;
const NAMES = Array.from(
  { length: 10 },
  (_, at) => `agent-${String(at + 1).padStart(2, "0")}`,
);
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

function adopterFiles() {
  const files: Record<string, string> = {
    "policies/team.yaml":
      "- rule: Read files\n  id: read\n  tool: files\n  operation: file.read\n  resource: { kind: file, match: any }\n  effect: allow\n",
    "skills/agents/lessons.md": "# Lessons\n\nWhat we learned.\n",
    "skills/agents/archive/2025.md": "---\ntitle: Archive\n---\nOld.\n",
    "skills/agents/refs/glossary.md": "Terms.\n",
    "skills/checklist/SKILL.md":
      "---\nname: checklist\ndescription: The checklist.\n---\nCheck.\n",
  };
  NAMES.forEach((name, at) => {
    const nested = at === 9 ? "modes/" : "";
    files[`skills/agents/${nested}${name}.md`] = agentFile(
      [
        `name: ${name}`,
        `description: Does task ${at + 1}.`,
        `tools: Read, Grep${at % 3 === 0 ? ", Bash(git diff *)" : ""}`,
        `effort: ${EFFORTS[at % EFFORTS.length]}`,
        ...(at % 4 === 0 ? ["model: sonnet"] : []),
        ...(at % 5 === 0 ? ["disallowedTools: Write"] : []),
        ...(at === 0 ? ["skills: [checklist]"] : []),
      ].join("\n"),
      `You are ${name}.\n\nDo task ${at + 1} well.\n`,
    );
  });
  return files;
}

const sourceOf = (name: string) =>
  name === "agent-10"
    ? "skills/agents/modes/agent-10.md"
    : `skills/agents/${name}.md`;

/** The project, with .claude/agents/<name>.md linked to each source. */
function adopter(bin?: string) {
  const p = bin ? project(adopterFiles(), bin) : project(adopterFiles());
  mkdirSync(join(p.cwd, ".claude/agents"), { recursive: true });
  for (const name of NAMES)
    symlinkSync(
      `../../${sourceOf(name)}`,
      join(p.cwd, `.claude/agents/${name}.md`),
    );
  return p;
}

const sha = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");

/** A frontmatter file's fields and body. */
function readAgent(text: string) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text)!;
  return { front: parse(match[1]!) as Record<string, unknown>, body: match[2] };
}

const list = (value: unknown) =>
  typeof value === "string"
    ? value.split(",").map((each) => each.trim())
    : value;

/** What apply would write for each agent on Claude Code. */
const generated = (p: ReturnType<typeof project>) =>
  Object.fromEntries(
    planFor(p, "claude-code")
      .files.filter((file) => file.path.startsWith(".claude/agents/"))
      .map((file) => [file.path, file.content.toString()]),
  );

async function imported(bin?: string) {
  const p = adopter(bin);
  const done = await p.run("import", "--skills", "skills/checklist", "--yes");
  expect(done.err).toBe("");
  expect(done.code).toBe(0);
  const added = await p.run("add", "./policies/team.yaml");
  expect(added.err).toBe("");
  expect(added.code).toBe(0);
  return p;
}

describe.skipIf(windows)("an Agent read from a host file", () => {
  test("import references in-project agents with from, copies nothing, and adopts the links", async () => {
    const p = adopter();
    const { code, out } = await p.run(
      "import",
      "--skills",
      "skills/checklist",
      "--yes",
    );
    expect(code).toBe(0);
    expect(out).toContain(`Agents (${NAMES.length})`);
    expect(out).toContain(
      ".claude/agents/agent-01.md is a link to skills/agents/agent-01.md: apply replaces the link",
    );
    const docs = parseAllDocuments(p.read("agents/agents.yaml")).map(
      (doc) =>
        doc.toJS() as {
          kind: string;
          metadata: { name: string };
          spec: Record<string, unknown>;
        },
    );
    const agents = docs.filter((doc) => doc.kind === "Agent");
    expect(agents).toHaveLength(NAMES.length);
    expect(docs.find((doc) => doc.metadata.name === "agent-01")!.spec).toEqual({
      from: { path: "../skills/agents/agent-01.md", format: "claude-agent/v1" },
      skills: ["../skills/checklist"],
    });
    expect(docs.find((doc) => doc.metadata.name === "agent-10")!.spec).toEqual({
      from: {
        path: "../skills/agents/modes/agent-10.md",
        format: "claude-agent/v1",
      },
    });
    // No instructions or skills are copied in: the sources stay the sources.
    expect(existsSync(join(p.cwd, "agents/agent-01.md"))).toBe(false);
    expect(existsSync(join(p.cwd, "agents/skills"))).toBe(false);
    const adopted = JSON.parse(p.read(".nodrail/adopted.json"));
    expect(adopted.files[".claude/agents/agent-01.md"]).toEqual({
      sha256: sha(readFileSync(join(p.cwd, "skills/agents/agent-01.md"))),
      link: "../../skills/agents/agent-01.md",
    });
    expect(adopted.adopted).toBe(1);
    for (const name of NAMES)
      expect(readlinkSync(join(p.cwd, `.claude/agents/${name}.md`))).toBe(
        `../../${sourceOf(name)}`,
      );
  });

  test("--copy keeps copying every agent and skill in", async () => {
    const p = adopter();
    expect(
      (await p.run("import", "--copy", "--skills", "skills/checklist", "--yes"))
        .code,
    ).toBe(0);
    expect(p.read("agents/agent-01.md")).toBe(
      "You are agent-01.\n\nDo task 1 well.\n",
    );
    expect(p.read("agents/skills/checklist/SKILL.md")).toContain("checklist");
    expect(p.read("agents/agents.yaml")).not.toContain("from:");
  });

  test("plan right after import changes nothing it says: each link is replaced, and says to edit the source", async () => {
    const p = await imported();
    const plan = planFor(p, "claude-code");
    expect(plan.problems).toEqual([]);
    expect(plan.steps.filter((step) => step.action === "conflict")).toEqual([]);
    for (const name of NAMES) {
      const step = plan.steps.find(
        (each) => each.path === `.claude/agents/${name}.md`,
      )!;
      expect(step.action).toBe("update");
      expect(step.why).toContain(
        `replaces your link to ../../${sourceOf(name)} with this file, which nodrail destroy puts back as a link`,
      );
      expect(step.why).toContain(
        `Edit ${sourceOf(name)}, not .claude/agents/${name}.md`,
      );
      // The resolved Agent, pinned by the digest of what was read.
      const source = plan.sources.find((each) => each.agent === name)!;
      expect(source).toMatchObject({
        path: sourceOf(name),
        format: "claude-agent/v1",
        sha256: sha(readFileSync(join(p.cwd, sourceOf(name)))),
      });
      // What apply writes says what the source says.
      const was = readAgent(p.read(sourceOf(name)));
      const now = readAgent(
        plan.files
          .find((file) => file.path === `.claude/agents/${name}.md`)!
          .content.toString(),
      );
      expect(now.body).toBe(was.body);
      for (const key of Object.keys(was.front))
        expect(list(now.front[key]), `${name}.${key}`).toEqual(
          list(was.front[key]),
        );
    }
    const text = await p.run("plan");
    expect(text.out).toContain(
      `agent-01 ← skills/agents/agent-01.md (claude-agent/v1) sha256 ${sha(readFileSync(join(p.cwd, "skills/agents/agent-01.md")))}`,
    );
    expect(text.out).toContain("tools: Read, Grep, Bash(git diff *)");
  });

  test("the lock and the workspace revision hold the source's digest", async () => {
    const p = await imported();
    const lock = parse(p.read("nodrail.lock.yaml")) as {
      files: { path: string; sha256: string }[];
      workspace: { files: { path: string; sha256: string }[] };
    };
    const digest = sha(readFileSync(join(p.cwd, "skills/agents/agent-07.md")));
    expect(lock.files).toContainEqual({
      path: "skills/agents/agent-07.md",
      sha256: digest,
    });
    expect(lock.workspace.files).toContainEqual({
      path: "skills/agents/agent-07.md",
      sha256: digest,
    });
  });

  test("an edit to the source is a change the lock reviews, and apply regenerates it; destroy puts every link back", async () => {
    const p = await imported();
    expect((await p.run("apply", "--yes")).code).toBe(0);
    const applied = ".claude/agents/agent-02.md";
    expect(lstatSync(join(p.cwd, applied)).isSymbolicLink()).toBe(false);
    expect(p.read("skills/agents/agent-02.md")).toContain("Do task 2 well.");
    writeFileSync(
      join(p.cwd, "skills/agents/agent-02.md"),
      p
        .read("skills/agents/agent-02.md")
        .replace("effort: medium", "effort: max"),
    );
    const stale = await p.run("plan");
    expect(stale.code).toBe(1);
    expect(stale.out).toContain(
      "! policy: skills/agents/agent-02.md changed since it was locked. Run `nodrail policy lock` to review it.",
    );
    const locked = await p.run("policy", "lock");
    expect(locked.out).toContain("~ skills/agents/agent-02.md");
    const plan = planFor(p, "claude-code");
    expect(plan.steps.find((step) => step.path === applied)!.action).toBe(
      "update",
    );
    expect((await p.run("apply", "--yes")).code).toBe(0);
    expect(readAgent(p.read(applied)).front.effort).toBe("max");
    // The source was only ever read.
    expect(p.read("skills/agents/agent-02.md")).toContain("effort: max");
    expect((await p.run("destroy", "--yes")).code).toBe(0);
    for (const name of NAMES)
      expect(readlinkSync(join(p.cwd, `.claude/agents/${name}.md`))).toBe(
        `../../${sourceOf(name)}`,
      );
    // The import's record stays, so apply takes the links over again.
    expect(existsSync(join(p.cwd, ".nodrail/adopted.json"))).toBe(true);
    const again = await p.run("apply", "--yes");
    expect(again.err).toBe("");
    expect(again.code).toBe(0);
    expect(lstatSync(join(p.cwd, applied)).isSymbolicLink()).toBe(false);
  });

  test("a field nodrail.yaml sets wins over the file's, and plan names what it replaces", async () => {
    const p = await imported();
    const resources = p
      .read("agents/agents.yaml")
      .replace(
        "  from:\n    path: ../skills/agents/agent-03.md\n    format: claude-agent/v1\n",
        "  from:\n    path: ../skills/agents/agent-03.md\n    format: claude-agent/v1\n  effort: low\n",
      );
    writeFileSync(join(p.cwd, "agents/agents.yaml"), resources);
    expect((await p.run("policy", "lock")).code).toBe(0);
    const plan = planFor(p, "claude-code");
    expect(plan.notes).toContain(
      "agent-03: effort: nodrail.yaml's low replaces skills/agents/agent-03.md's high",
    );
    expect(
      readAgent(generated(p)[".claude/agents/agent-03.md"]!).front.effort,
    ).toBe("low");
  });

  test("a field the file has and an Agent doesn't is a note, and with --strict a problem", async () => {
    const p = await imported();
    writeFileSync(
      join(p.cwd, "skills/agents/agent-04.md"),
      p
        .read("skills/agents/agent-04.md")
        .replace("name: agent-04", "name: agent-04\ncolor: blue"),
    );
    expect((await p.run("policy", "lock")).code).toBe(0);
    const note =
      "agent-04: skills/agents/agent-04.md has color, which an Agent has no place for, so it isn't carried";
    expect(planFor(p, "claude-code").notes).toContain(note);
    const strict = await p.run("plan", "--strict");
    expect(strict.code).toBe(1);
    expect(strict.out).toContain(`! --strict: ${note}`);
  });

  test("an Agent from a Claude Code file is written for Codex too", async () => {
    const p = await imported(codexTools());
    writeFileSync(
      join(p.cwd, "nodrail.yaml"),
      p
        .read("nodrail.yaml")
        .replace("runtime: claude-code", "runtimes: [claude-code, codex]"),
    );
    // Read from the Claude Code file each time: an edit there reaches Codex.
    writeFileSync(
      join(p.cwd, "skills/agents/agent-03.md"),
      p
        .read("skills/agents/agent-03.md")
        .replace(
          "description: Does task 3.",
          "description: Does task 3, for Codex too.",
        ),
    );
    expect((await p.run("policy", "lock")).code).toBe(0);
    const plan = planFor(p, "codex");
    expect(plan.sources.map((each) => each.agent)).toContain("agent-03");
    const file = plan.files.find(
      (each) => each.path === ".codex/agents/agent-03.toml",
    )!;
    const toml = parseToml(file.content.toString()) as Record<string, string>;
    expect(toml.name).toBe("agent-03");
    expect(toml.description).toBe("Does task 3, for Codex too.");
    expect(toml.model_reasoning_effort).toBe("high");
    expect(toml.developer_instructions).toContain("Do task 3 well.");
  });

  test("eject writes the Agent out in full, and apply writes the same files", async () => {
    const p = await imported();
    const before = generated(p);
    const ejected = await p.run("eject", "agent-01");
    expect(ejected.code).toBe(0);
    expect(ejected.out).toContain(
      "agent-01: written out in agents/agents.yaml, instructions in agents/agent-01.md; skills/agents/agent-01.md is no longer read",
    );
    expect(p.read("agents/agent-01.md")).toBe(
      "You are agent-01.\n\nDo task 1 well.\n",
    );
    const spec = parseAllDocuments(p.read("agents/agents.yaml"))
      .map((doc) => doc.toJS())
      .find((doc) => doc.metadata.name === "agent-01").spec;
    expect(spec).not.toHaveProperty("from");
    expect(spec).toMatchObject({
      description: "Does task 1.",
      instructions: "./agent-01.md",
      effort: "low",
      model: "sonnet",
      tools: ["Read", "Grep", "Bash(git diff *)"],
      disallowedTools: ["Write"],
      skills: ["../skills/checklist"],
    });
    expect((await p.run("eject", "--all")).code).toBe(0);
    expect(p.read("agents/agents.yaml")).not.toContain("from:");
    expect((await p.run("policy", "lock")).code).toBe(0);
    expect(generated(p)).toEqual(before);
    expect(planFor(p, "claude-code").sources).toEqual([]);
  });
});

describe.skipIf(windows)("what an Agent can't be read from", () => {
  const withAgent = (spec: string, files: Record<string, string> = {}) =>
    project({
      "nodrail.yaml":
        "kind: nodrail.project/v1\nruntime: claude-code\nresources: ./agents.yaml\nimports:\n  - ./team.yaml\n",
      "team.yaml":
        "- rule: Read files\n  id: read\n  tool: files\n  operation: file.read\n  resource: { kind: file, match: any }\n  effect: allow\n",
      "agents.yaml": `apiVersion: nodrail.com/v1alpha1\nkind: Agent\nmetadata: { name: one }\nspec:\n${spec}\n---\napiVersion: nodrail.com/v1alpha1\nkind: Team\nmetadata: { name: t }\nspec: { members: [one] }\n`,
      ...files,
    });

  test("a file nodrail writes, a link that leads out, an unknown format", async () => {
    const generatedPlace = withAgent(
      "  from: { path: ./.claude/agents/one.md, format: claude-agent/v1 }",
      {
        ".claude/agents/one.md": agentFile("name: one\ndescription: d", "x\n"),
      },
    );
    const written = await generatedPlace.run("policy", "lock");
    expect(written.code).toBe(1);
    expect(written.err).toContain(
      "nodrail apply writes there, so an Agent can't be read from it",
    );

    const secret = mkdtempSync(join(tmpdir(), "nodrail-secret-"));
    writeFileSync(
      join(secret, "one.md"),
      agentFile("name: one\ndescription: s", "secret\n"),
    );
    const escaping = withAgent(
      "  from: { path: ./sources/one.md, format: claude-agent/v1 }",
    );
    mkdirSync(join(escaping.cwd, "sources"));
    symlinkSync(join(secret, "one.md"), join(escaping.cwd, "sources/one.md"));
    const out = await escaping.run("policy", "lock");
    expect(out.code).toBe(1);
    expect(out.err).toContain("The path leaves the project folder");
    expect(out.err + out.out).not.toContain("secret\n");

    const unknown = withAgent(
      "  from: { path: ./one.md, format: cursor-agent/v1 }",
      { "one.md": agentFile("name: one\ndescription: d", "x\n") },
    );
    const format = await unknown.run("policy", "lock");
    expect(format.code).toBe(1);
    expect(format.err).toContain(
      "One of claude-agent/v1, codex-agent/v1, copilot-agent/v1",
    );
  });
});
