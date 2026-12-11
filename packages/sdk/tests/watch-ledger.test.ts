// Audit mode with no server: `connect: { decide: local, enforce: watch }`.
// A call the policy would deny goes ahead, and the ledger says both what
// happened (the action, its change, its reservations) and what enforcement
// would have done (`run.watched`). The setup guard still denies.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { stringify } from "yaml";
import { readRuns } from "../src/ledger.ts";
import { cli } from "./run-cli.ts";
import {
  hookAnswer,
  ledgerEvents,
  scratchRepo,
} from "./support/hook-answers.ts";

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

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** A repository whose lock pins `connect: { decide: local, enforce }`. */
function watchedRepo(enforce: "on" | "watch" = "watch", applied = enforce) {
  const { repo, file } = scratchRepo(RULES, "nodrail-watch-", "main");
  const manifest = stringify({ connect: { decide: "local", enforce } });
  writeFileSync(join(repo, "nodrail.yaml"), manifest);
  writeFileSync(
    join(repo, "nodrail.lock.yaml"),
    stringify({
      manifest: { sha256: digest(manifest) },
      effective: { sha256: digest(RULES) },
      workspace: { sha256: "4".repeat(64) },
    }),
  );
  mkdirSync(join(repo, ".nodrail"));
  const config = join(repo, ".nodrail", "connect.json");
  writeFileSync(config, JSON.stringify({ decide: "local", enforce: applied }));
  const call = (tool_name: string, tool_input: object) =>
    cli(
      ["hook", file, "--connect", config],
      JSON.stringify({
        hook_event_name: "PreToolUse",
        session_id: "s-1",
        cwd: repo,
        transcript_path: "/dev/null",
        tool_use_id: `toolu_${tool_name}_${JSON.stringify(tool_input).length}_${Math.random().toString(36).slice(2, 8)}`,
        tool_name,
        tool_input,
      }),
    );
  return {
    repo,
    call,
    events: () => ledgerEvents(join(repo, ".git", "nodrail", "runs")),
  };
}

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
      rule: expect.stringMatching(/^no-push/),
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
        rule: expect.stringMatching(/^review-before-commit/),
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
