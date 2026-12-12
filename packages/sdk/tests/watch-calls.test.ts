// Audit mode names the call it let go ahead, as far as a rule would match
// it: a program and its subcommand, a project-relative path, an agent. An
// argument's value is kept nowhere.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { readRuns, record } from "../src/ledger.ts";
import { watchedRepo } from "./support/watched-repo.ts";

/** Covers nothing the tests call, so every call is watched. */
const NOTHING = `
- required_engine_version: 3
- rule: One thing
  command: "true"
  effect: allow
`;

const SECRET = "hunter2-correct-horse";

const named = async (tool: string, input: (repo: string) => object) => {
  const r = watchedRepo(NOTHING);
  const answer = await r.call(tool, input(r.repo));
  expect(answer.stdout).toBe("");
  return { call: r.watched()[0]?.call, r, answer };
};

describe("a watched shell command", () => {
  test.each([
    ["git push origin main", "git push"],
    ["nohup pnpm test --filter web", "pnpm test"],
    ["./scripts/deploy.sh production", "./scripts/deploy.sh"],
    ["cd web && git add . && git commit -m fix", "cd; git add; git commit"],
    ["git status; git status", "git status"],
    ["cat a.txt | grep x", "cat; grep"],
    ["python3 build.py", "python3"],
    ["git -C /tmp push", "git"],
    // A word after a program with no subcommands is a value.
    [`mysql ${SECRET}`, "mysql"],
    [`echo ${SECRET}`, "echo"],
    [`login --password ${SECRET}`, "login"],
    [`git push https://me:${SECRET}@example.com/x.git`, "git push"],
    [`git ${SECRET}/x`, "git"],
    // Not a command the parser can split: never guessed at, never shown.
    [`TOKEN=${SECRET} deploy`, "(unparseable command)"],
    [`echo ${SECRET} > out`, "(unparseable command)"],
    [`git push $(cat ${SECRET})`, "(unparseable command)"],
    [`cat <<EOF\n${SECRET} value\nEOF`, "(unparseable command)"],
    [`echo "${SECRET}`, "(unparseable command)"],
    [`"${SECRET} with spaces" x`, "(unparseable command)"],
    [`deploy:${SECRET}@example.com x`, "(unparseable command)"],
    ["tool@1.2 x", "(unparseable command)"],
    // Outside the project, the folder it is in says nothing a rule needs.
    [`/opt/${SECRET}/bin/tool x`, "tool"],
    [`~/${SECRET}/tool x`, "tool"],
    [`../${SECRET}/tool x`, "tool"],
    ["/usr/bin/git push origin", "git push"],
    [`AKIAIOSFODNN7EXAMPLE x`, "(unparseable command)"],
  ])("%j is named %j", async (command, expected) => {
    const { call, r, answer } = await named("Bash", () => ({ command }));
    expect(call).toBe(expected);
    const kept = JSON.stringify(r.events()) + answer.stdout + answer.stderr;
    expect(kept).not.toContain(SECRET);
    expect(kept).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  test("a program in the project is named by its path there", async () => {
    const { call } = await named("Bash", (repo) => ({
      command: `${join(repo, "scripts", "deploy.sh").replaceAll("\\", "/")} x`,
    }));
    expect(call).toBe("scripts/deploy.sh");
  });

  test("a long chain is cut, with how many are left out", async () => {
    const { call } = await named("Bash", () => ({
      command: ["a", "b", "c", "d", "e", "f", "g"].join(" && "),
    }));
    expect(call).toBe("a; b; c; d; e; +2");
  });
});

describe("any other watched call", () => {
  test("a file is named by its path in the project, from any folder", async () => {
    const r = watchedRepo(NOTHING);
    mkdirSync(join(r.repo, "web"));
    const file_path = join(r.repo, "src", "app.ts");
    await r.call("Write", { file_path, content: SECRET });
    await r.call("Read", { file_path }, { cwd: join(r.repo, "web") });
    await r.call("Read", { file_path: "/etc/hosts" });
    expect(r.watched().map((event) => event.call)).toEqual([
      "src/app.ts",
      "src/app.ts",
      "(outside the project)",
    ]);
    expect(JSON.stringify(r.events())).not.toContain(SECRET);
  });

  test("a subagent by its type, a web address by its host, an MCP call by its server and tool", async () => {
    const r = watchedRepo(NOTHING);
    await r.call("Agent", { subagent_type: "qa", prompt: SECRET });
    await r.call("Skill", { skill: "deploy", args: SECRET });
    await r.call("WebFetch", {
      url: `https://api.example.com/v1?key=${SECRET}`,
      prompt: "x",
    });
    await r.call("WebSearch", { query: SECRET });
    await r.call("mcp__github__create_issue", { title: SECRET });
    expect(r.watched().map((e) => [e.tool, e.operation, e.call])).toMatchObject(
      [
        ["claude-code", "agent", "agent qa"],
        ["claude-code", "skill", "skill deploy"],
        ["web", expect.stringContaining("fetch"), "api.example.com"],
        ["web", "search", undefined],
        ["github", "create_issue", undefined],
      ],
    );
    expect(JSON.stringify(r.events())).not.toContain(SECRET);
  });
});

test("a record from before the call was named still reads", () => {
  const r = watchedRepo(NOTHING);
  const old = {
    type: "run.watched",
    step: null,
    agent: "main",
    at: "2026-12-11T10:00:00.000Z",
    tool: "shell",
    operation: "command.run",
    outcome: "deny",
    rule: "no-push",
    reason: "rule",
  } as const;
  record(r.ledger, "feat/x", old);
  expect(readRuns(r.ledger)[0]?.events).toEqual([old]);
});
