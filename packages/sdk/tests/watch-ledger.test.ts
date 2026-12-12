// Audit mode with no server: `connect: { decide: local, enforce: watch }`.
// A call the policy would deny goes ahead, and the ledger says both what
// happened (the action, its change, its reservations) and what enforcement
// would have done (`run.watched`). The setup guard still denies.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { readRuns } from "../src/ledger.ts";
import { hookAnswer } from "./support/hook-answers.ts";
import { watchedRepo as repoWith } from "./support/watched-repo.ts";

const RULES = `
- required_engine_version: 3
- rule: Look around
  command: ls
  effect: allow
- rule: No pushing
  id: no-push
  command: { prefix: git push }
  effect: deny
- gate: Review before a commit
  id: review-before-commit
  command: { prefix: git commit }
  requires:
    - { agent: reviewer, verdict: ship }
  otherwise: deny
- budget: One call
  id: one-call
  per: run
  tool_calls: 2
  otherwise: deny
`;

/** The repository above in audit mode, or enforcing. */
const watchedRepo = (
  enforce: "on" | "watch" = "watch",
  applied: "on" | "watch" = enforce,
) => repoWith(RULES, enforce, applied);

describe("audit mode with no server", () => {
  test("a call the rules deny goes ahead, recorded as it happened and as it would have been denied", async () => {
    const r = watchedRepo();
    const pushed = await r.call("Bash", { command: "git push origin main" });
    expect(hookAnswer(pushed.stdout).permissionDecision).toBe("allow");
    const [watched, action] = r.events();
    expect(watched).toMatchObject({
      type: "run.watched",
      tool: "shell",
      operation: "command.run",
      outcome: "deny",
      rule: "no-push",
      reason: "rule",
    });
    expect(action).toMatchObject({ type: "action", outcome: "allow" });
    expect(action).not.toHaveProperty("gate");
    expect(watched?.key).toBe(action?.key);
  });

  test("a held gate and an unmatched call are watched with their reasons", async () => {
    const r = watchedRepo();
    await r.call("Bash", { command: "git commit -m x" });
    await r.call("Bash", { command: "rm -rf build" });
    const watched = r.events().filter((e) => e.type === "run.watched");
    expect(watched).toMatchObject([
      {
        rule: "review-before-commit",
        reason: "gate",
        outcome: "deny",
      },
      { rule: null, reason: "unmatched", outcome: "none" },
    ]);
  });

  test("a watched call counts, so later calls see the real history", async () => {
    const r = watchedRepo();
    // A watched write is a change that went ahead.
    await r.call("Write", { file_path: join(r.repo, "a.txt"), content: "a" });
    // The budget allows two calls: the write and this one.
    await r.call("Bash", { command: "ls" });
    // Over it, because the watched write counted.
    await r.call("Bash", { command: "ls" });
    const actions = r.events().filter((e) => e.type === "action");
    expect(actions.map((a) => [a.operation, a.outcome, a.change])).toEqual([
      ["file.write", "allow", true],
      ["command.run", "allow", false],
      ["command.run", "allow", false],
    ]);
    const watched = r.events().filter((e) => e.type === "run.watched");
    expect(watched).toMatchObject([
      { operation: "file.write", reason: "unmatched" },
      { operation: "command.run", rule: "one-call", reason: "budget" },
    ]);
  });

  test("the setup guard still denies in watch mode, and records no watched call", async () => {
    const r = watchedRepo();
    const edited = await r.call("Write", {
      file_path: join(r.repo, "nodrail.yaml"),
      content: "connect: { decide: local, enforce: watch }\n",
    });
    expect(hookAnswer(edited.stdout).permissionDecision).toBe("deny");
    expect(r.events().some((e) => e.type === "run.watched")).toBe(false);
  });

  test("an applied connection that says watch while the lock says on is refused, never watched", async () => {
    const r = watchedRepo("on", "watch");
    const pushed = await r.call("Bash", { command: "ls" });
    expect(hookAnswer(pushed.stdout).permissionDecision).toBe("deny");
    expect(r.events()).toEqual([]);
  });

  test("enforcing, the same call is denied and nothing is watched", async () => {
    const r = watchedRepo("on");
    const pushed = await r.call("Bash", { command: "git push origin main" });
    expect(hookAnswer(pushed.stdout).permissionDecision).toBe("deny");
    expect(r.events().some((e) => e.type === "run.watched")).toBe(false);
  });

  test("run.watched is a run.* type, which readers that predate it read past", async () => {
    const r = watchedRepo();
    await r.call("Bash", { command: "git push origin main" });
    const folder = join(r.repo, ".git", "nodrail", "runs");
    const [name = ""] = readdirSync(folder);
    const lines = readFileSync(join(folder, name), "utf8").trim().split("\n");
    const types = lines.map(
      (line) => (JSON.parse(line) as { event: { type: string } }).event.type,
    );
    expect(types).toEqual(["run.watched", "action"]);
    // What released readers skip (ledger.ts, laterRunEvent).
    expect(types[0]).toMatch(/^run\.[a-z_.]{1,40}$/);
    expect(readRuns(folder)[0]?.events.map((e) => e.type)).toEqual(types);
  });
});

test("a rule or gate that compiles to several is recorded under the id it was declared with", async () => {
  const r = repoWith(`
- required_engine_version: 3
- list: shared-branches
  items: [git push origin main, git push origin release]
- gate: Review first
  command: { prefix: git commit }
  requires:
    - { agent: reviewer, verdict: ship }
  otherwise: deny
- rule: Shared branches
  id: shared
  command: { list: shared-branches, match: prefix }
  effect: deny
`);
  for (const command of [
    "git commit",
    "git commit -m x",
    "git push origin main",
    "git push origin release --force",
  ])
    await r.call("Bash", { command });
  expect(r.watched().map(({ reason, rule }) => [reason, rule])).toEqual([
    ["gate", "review-first"],
    ["gate", "review-first"],
    ["rule", "shared"],
    ["rule", "shared"],
  ]);
});
