// `runs.issue_pattern` in nodrail.yaml: apply writes it where the hook reads
// a run's issue key from its branch, and both hosts' hooks are told; a
// pattern that isn't a regular expression is refused.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { RUNS_FILE } from "../src/setup/run-settings.ts";
import {
  codexTools,
  locked,
  project as setupProject,
  RESOURCES,
  windows,
} from "./support/setup-project.ts";

const RUNS = `runs:
  issue_pattern: "gh-(\\\\d+)"
`;

async function project(runs = RUNS, runtime = "claude-code") {
  const files = {
    ...RESOURCES,
    "nodrail.yaml": `${RESOURCES["nodrail.yaml"].replace("claude-code", runtime)}${runs}`,
  };
  return locked(files, runtime === "codex" ? codexTools() : undefined);
}

describe("runs.issue_pattern", () => {
  test("apply writes the pattern, and the hook is told", async () => {
    const p = await project();
    const plan = await p.run("plan");
    expect(plan.code).toBe(0);
    expect(plan.out).toContain(`+ ${RUNS_FILE}`);
    expect((await p.run("apply", "--yes")).code).toBe(0);
    expect(JSON.parse(p.read(RUNS_FILE))).toEqual({
      issue_pattern: "gh-(\\d+)",
    });
    expect(p.read(".claude/settings.json")).toContain(
      `--runs \\"$CLAUDE_PROJECT_DIR/${RUNS_FILE}\\"`,
    );
  });

  test("without it, no file and no flag", async () => {
    const p = await project("");
    expect((await p.run("apply", "--yes")).code).toBe(0);
    expect(existsSync(join(p.cwd, RUNS_FILE))).toBe(false);
    expect(p.read(".claude/settings.json")).not.toContain("--runs");
  });

  test("a pattern that isn't a regular expression is refused", async () => {
    const p = setupProject({
      ...RESOURCES,
      "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}runs:\n  issue_pattern: "("\n`,
    });
    const { code, err } = await p.run("policy", "lock");
    expect(code).not.toBe(0);
    expect(err).toContain(
      "runs.issue_pattern: the issue pattern isn't a regular expression",
    );
  });

  test("issues: false turns issue keys off, and the hook is told", async () => {
    const p = await project("runs:\n  issues: false\n");
    expect((await p.run("apply", "--yes")).code).toBe(0);
    expect(JSON.parse(p.read(RUNS_FILE))).toEqual({ issues: false });
    expect(p.read(".claude/settings.json")).toContain("--runs");
  });

  test("a pattern next to issues: false is refused", async () => {
    const p = setupProject({
      ...RESOURCES,
      "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}runs:\n  issues: false\n  issue_pattern: "gh-\\\\d+"\n`,
    });
    const { code, err } = await p.run("policy", "lock");
    expect(code).not.toBe(0);
    expect(err).toContain("issue keys are off (issues: false)");
  });

  test.skipIf(windows)("Codex's hook is told too", async () => {
    const p = await project(RUNS, "codex");
    await p.run("apply", "--yes");
    expect(p.read(".codex/hooks.json")).toContain("--runs '");
  });
});
