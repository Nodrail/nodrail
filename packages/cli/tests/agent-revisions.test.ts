// Each agent's revision: one digest of its definition (its Agent resource,
// instructions and skill files, hashed as the lock hashes them), which
// `nodrail apply` installs in `.nodrail/revisions.json` for the hook to
// record on the agent's steps.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { SetupAgent } from "@nodrail/sdk/yaml";
import { sha256 } from "../src/project/lockfile.ts";
import { agentRevisions, contentFiles } from "../src/project/workspace.ts";
import { fileOf, locked, planFor, RESOURCES } from "./support/setup-project.ts";

function folder() {
  const root = mkdtempSync(join(tmpdir(), "nodrail-revision-"));
  mkdirSync(join(root, "skills", "notes"), { recursive: true });
  writeFileSync(join(root, "lead.md"), "You lead.\n");
  writeFileSync(join(root, "skills", "notes", "SKILL.md"), "Write notes.\n");
  return root;
}

const agent = (overrides: Partial<SetupAgent> = {}): SetupAgent => ({
  name: "lead",
  file: "resources/lead.yaml",
  source: null,
  description: null,
  instructions: "lead.md",
  skills: ["skills/notes"],
  model: null,
  tools: null,
  disallowedTools: null,
  effort: null,
  maxTurns: null,
  ...overrides,
});

const revision = (
  root: string,
  of = agent(),
  plugins: { folder: string }[] = [],
  composed?: () => unknown,
) =>
  agentRevisions(
    root,
    { agents: [of], plugins: plugins as never },
    sha256,
    composed,
  )[of.name]!;

describe("an agent's revision", () => {
  test("is the same for the same definition, on any machine", () => {
    const one = folder();
    const two = folder();
    expect(revision(one)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(revision(one)).toBe(revision(two));
    // Where the resource was declared is no part of it.
    expect(revision(one, agent({ file: "elsewhere.yaml" }))).toBe(
      revision(one),
    );
  });

  test("changes with its Skill, its instructions or its resource", () => {
    const root = folder();
    const before = revision(root);
    writeFileSync(
      join(root, "skills", "notes", "SKILL.md"),
      "Write notes.\nCite sources.\n",
    );
    const skill = revision(root);
    expect(skill).not.toBe(before);
    writeFileSync(join(root, "skills", "notes", "extra.md"), "More.\n");
    expect(revision(root)).not.toBe(skill);
    const files = revision(root);
    writeFileSync(join(root, "lead.md"), "You lead, carefully.\n");
    expect(revision(root)).not.toBe(files);
    const instructions = revision(root);
    expect(revision(root, agent({ model: "opus" }))).not.toBe(instructions);
  });

  test("changes with a plugin's files, which the host loads for every agent", () => {
    const root = folder();
    mkdirSync(join(root, "plugins", "kit", "skills"), { recursive: true });
    writeFileSync(join(root, "plugins", "kit", "skills", "SKILL.md"), "One.\n");
    const plugins = [{ folder: "plugins/kit" }];
    const before = revision(root, agent(), plugins);
    expect(before).not.toBe(revision(root));
    writeFileSync(join(root, "plugins", "kit", "skills", "SKILL.md"), "Two.\n");
    expect(revision(root, agent(), plugins)).not.toBe(before);
  });

  test("changes with what nodrail composes into its file", () => {
    const root = folder();
    const of = (receipt: string) =>
      revision(root, agent(), [], () => ({ receipt, briefs: "" }));
    expect(of(`sha256:${"a".repeat(64)}`)).not.toBe(
      of(`sha256:${"b".repeat(64)}`),
    );
    expect(of(`sha256:${"a".repeat(64)}`)).toBe(of(`sha256:${"a".repeat(64)}`));
  });

  test("hashes each file as the lock does", () => {
    const root = folder();
    expect(
      contentFiles(root, { agents: [agent()], plugins: [] }, sha256),
    ).toEqual([
      { path: "lead.md", sha256: sha256(readFileSync(join(root, "lead.md"))) },
      {
        path: "skills/notes/SKILL.md",
        sha256: sha256(readFileSync(join(root, "skills", "notes", "SKILL.md"))),
      },
    ]);
  });

  test("apply installs each member's, and a Skill edit gives a new one", async () => {
    const p = await locked();
    expect((await p.run("apply", "--yes")).code).toBe(0);
    const read = () =>
      JSON.parse(
        readFileSync(join(p.cwd, ".nodrail", "revisions.json"), "utf8"),
      ) as {
        version: number;
        agents: Record<string, string>;
      };
    const first = read();
    expect(first.version).toBe(1);
    expect(Object.keys(first.agents).sort()).toEqual(["lead", "publisher"]);
    const skill = Object.keys(RESOURCES).find((path) =>
      path.endsWith("SKILL.md"),
    )!;
    p.write(
      skill,
      `${RESOURCES[skill as keyof typeof RESOURCES]}\nOne more rule.\n`,
    );
    expect((await p.run("policy", "lock")).code).toBe(0);
    expect((await p.run("apply", "--yes")).code).toBe(0);
    const second = read();
    // Only the agent that uses the skill gets a new revision.
    const changed = Object.keys(first.agents).filter(
      (name) => first.agents[name] !== second.agents[name],
    );
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.length).toBeLessThan(2);
  });

  test("a receipt contract's edit gives its agent a new one", async () => {
    const shapes = (max: number) => `shapes:
  review:
    properties:
      verdict: { values: [ship, fix-first], role: verdict }
      issue: { type: string, max: ${max} }
receipts:
  publisher: { shape: review }
`;
    const agents = RESOURCES["resources/agents.yaml"].replace(
      "kind: Agent\nmetadata: { name: publisher }",
      "kind: Agent\nmetadata: { name: publisher }\nspec: { receipt: publisher }",
    );
    const files = (max: number) => ({
      ...RESOURCES,
      "resources/agents.yaml": agents,
      "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}${shapes(max)}`,
    });
    const p = await locked(files(100));
    const read = () =>
      (
        JSON.parse(
          fileOf(planFor(p, "claude-code"), ".nodrail/revisions.json"),
        ) as { agents: Record<string, string> }
      ).agents;
    const before = read();
    p.write("nodrail.yaml", files(200)["nodrail.yaml"]);
    expect((await p.run("policy", "lock")).code).toBe(0);
    const after = read();
    expect(after.publisher).not.toBe(before.publisher);
    expect(after.lead).toBe(before.lead);
  });
});
