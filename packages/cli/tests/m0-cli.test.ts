// Small things a person meets first: a command's own --help, contract test
// cases from the terminal, and a warning when two agents a session can
// start share one name in runs and gates.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { ProjectSetup } from "@nodrail/sdk/yaml";
import type { Me } from "../src/api.ts";
import { tokenWarnings } from "../src/format.ts";
import { TOKEN, fakeApi } from "./support/fake-api.ts";
import { nameCollisionNotes } from "../src/setup/name-collisions.ts";
import { fakeIo } from "./support/fake-io.ts";
import { project, RESOURCES } from "./support/setup-project.ts";

describe("nodrail <command> --help", () => {
  test("prints that command's lines and flags, not every command", async () => {
    const t = fakeIo();
    expect(await t.run("plan", "--help")).toBe(0);
    const out = t.stdout();
    expect(out).toContain("Usage: nodrail plan");
    expect(out).toContain("plan [folder]");
    expect(out).toMatch(/--require-active\s+Exit 1 unless every host enforces/);
    expect(out).not.toContain("login  ");
    expect(out).not.toContain("job run <name>");
  });

  test("a subcommand group shows each of its lines, each flag once", async () => {
    const t = fakeIo();
    expect(await t.run("runs", "--help")).toBe(0);
    const out = t.stdout();
    expect(out).toContain("runs query [<name>]");
    expect(out.match(/--limit, --cursor/g)).toHaveLength(1);
  });

  test("every command's flags all have a description", async () => {
    for (const command of ["import", "observe", "stop", "job", "contracts"]) {
      const t = fakeIo();
      expect(await t.run(command, "--help")).toBe(0);
      expect(t.stdout()).not.toMatch(/^ {2}--[\w-]+$/m);
    }
  });

  test("nodrail --help still lists every command", async () => {
    const t = fakeIo();
    expect(await t.run("--help")).toBe(0);
    expect(t.stdout()).toContain("job run <name>");
    expect(t.stdout()).toContain("contracts test --cases <file>");
  });
});

const SHAPES = `shapes:
  qa-result:
    properties:
      verdict: { values: [pass, fail], role: verdict }
`;

describe("nodrail contracts test --cases", () => {
  const files = (cases: string) => ({
    ...RESOURCES,
    "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}${SHAPES}`,
    "cases.yaml": cases,
  });

  test("each case passes or fails as expected, and a failure exits 1", async () => {
    const p = project(
      files(`cases:
  - { name: pass is valid, target: shape:qa-result, value: { verdict: pass }, expect: valid }
  - name: maybe is invalid
    target: shape:qa-result
    value: { verdict: maybe }
    expect: invalid
    issues: ["verdict: enum"]
`),
    );
    const ok = await p.run("contracts", "test", "--cases", "cases.yaml");
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("pass  pass is valid");
    expect(ok.out).toContain("2 of 2 passed.");

    const bad = project(
      files(`- { name: wrong, target: shape:qa-result, value: { verdict: maybe }, expect: valid }
`),
    );
    const failed = await bad.run(
      "contracts",
      "test",
      "--cases",
      "cases.yaml",
      "--json",
    );
    expect(failed.code).toBe(1);
    expect(JSON.parse(failed.out)).toMatchObject({
      failed: 1,
      cases: [{ name: "wrong", passed: false }],
    });
  });

  test("a case naming nothing declared can't run, and says so", async () => {
    const p = project(
      files(`- { name: ghost, target: shape:nope, value: {}, expect: valid }
`),
    );
    const result = await p.run("contracts", "test", "--cases", "cases.yaml");
    expect(result.code).toBe(1);
    expect(result.out).toContain("No binding or shape shape:nope");
  });

  test("a file without cases, or no --cases, is refused", async () => {
    const p = project(files("just: text\n"));
    expect(
      (await p.run("contracts", "test", "--cases", "cases.yaml")).err,
    ).toContain("holds no cases");
    expect((await p.run("contracts", "test")).code).toBe(2);
  });
});

describe("agents that share a name in runs and gates", () => {
  const setup = (
    agents: string[],
    plugins: { name: string; folder: string }[],
  ) =>
    ({
      agents: agents.map((name) => ({ name })),
      plugins,
    }) as unknown as ProjectSetup;

  test("a plugin's agent named like a declared Agent is a note", () => {
    const root = mkdtempSync(join(tmpdir(), "nodrail-names-"));
    mkdirSync(join(root, "vendor/team/agents"), { recursive: true });
    writeFileSync(
      join(root, "vendor/team/agents/qa.md"),
      "---\nname: qa\n---\n",
    );
    const notes = nameCollisionNotes(
      root,
      setup(["team-qa", "lead"], [{ name: "team", folder: "vendor/team" }]),
    );
    expect(notes).toEqual([
      "Agent team-qa and plugin team's agent team:qa are both team-qa to runs and gates: a gate waiting for one is met by the other. Rename one.",
    ]);
  });

  test("names that stay apart, or a plugin with no agents, say nothing", () => {
    const root = mkdtempSync(join(tmpdir(), "nodrail-names-"));
    mkdirSync(join(root, "vendor/team/agents"), { recursive: true });
    writeFileSync(join(root, "vendor/team/agents/qa.md"), "x");
    expect(
      nameCollisionNotes(
        root,
        setup(
          ["qa", "lead"],
          [
            { name: "team", folder: "vendor/team" },
            { name: "other", folder: "vendor/none" },
          ],
        ),
      ),
    ).toEqual([]);
  });
});

describe("token warnings in login and whoami", () => {
  const me = (scopes: string[], expires: string | null) =>
    ({ token: { scopes, expires_at: expires } }) as unknown as Me;

  test("a read-only token that expires says nothing", () => {
    expect(tokenWarnings(me(["read"], "2027-01-30T00:00:00.000Z"))).toEqual([]);
  });

  test("one that never expires, or can change the workspace, is warned about", () => {
    const warnings = tokenWarnings(me(["read", "rules:write"], null));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("never expires");
    expect(warnings[1]).toContain("can rules:write");
  });

  test("whoami warns on stderr and keeps --json clean", async () => {
    const api = fakeApi({ scopes: ["read", "rules:write"] });
    const t = fakeIo({
      fetch: api.fetch,
      env: { NODRAIL_TOKEN: TOKEN },
    });
    expect(await t.run("whoami", "--json")).toBe(0);
    expect(() => JSON.parse(t.stdout())).not.toThrow();
    expect(t.stderr()).toContain("can rules:write");
    expect(t.stderr()).not.toContain("never expires");
  });
});
