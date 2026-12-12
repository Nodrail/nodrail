// Audit mode and what isn't a rule: a full run limit and a held path lock
// block nothing, at once, and are recorded; a person's stop still holds.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { MAX_EVENTS, readRuns, record, runFile } from "../src/ledger.ts";
import { stopInLedger } from "../src/run-stop.ts";
import { hookAnswer } from "./support/hook-answers.ts";
import { watchedRepo } from "./support/watched-repo.ts";

const HEAVY = `
- required_engine_version: 12
- rule: Anything in the shell
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- run_limit: One heavy suite at a time
  id: heavy
  max_active_runs: 1
  count: calls
  wait: 3
  command: { prefix: ./heavy.sh }
`;

const limited = (count: "sessions" | "runs", extra = "") => `
- required_engine_version: 12
- rule: Anything in the shell
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- run_limit: One at a time
  id: one-at-a-time
  max_active_runs: 1
  count: ${count}
  across: project
${extra}`;

const decision = (answer: { stdout: string }) =>
  hookAnswer(answer.stdout).permissionDecision;
const heavy = { command: "./heavy.sh --all" };

describe("a full run limit in audit mode", () => {
  test("a call past a full call limit goes ahead at once, recorded with the limit", async () => {
    const r = watchedRepo(HEAVY);
    expect(decision(await r.call("Bash", heavy, { session_id: "a" }))).toBe(
      "allow",
    );
    expect(r.watched()).toEqual([]);
    const began = Date.now();
    const past = await r.call("Bash", heavy, { session_id: "b" });
    const took = Date.now() - began;
    expect(past.stdout).toBe("");
    // The limit waits 3 s when it is enforced.
    expect(took).toBeLessThan(2500);
    expect(r.watched()).toMatchObject([
      {
        tool: "shell",
        operation: "command.run",
        outcome: "deny",
        reason: "limit",
        rule: "heavy",
      },
    ]);
    // It is recorded as it happened, too.
    expect(
      r.events().filter((e) => e.type === "action" && e.outcome === "allow"),
    ).toHaveLength(2);
  });

  test("the same policy enforced waits, then denies", async () => {
    const r = watchedRepo(HEAVY, "on");
    await r.call("Bash", heavy, { session_id: "a" });
    const began = Date.now();
    expect(decision(await r.call("Bash", heavy, { session_id: "b" }))).toBe(
      "deny",
    );
    expect(Date.now() - began).toBeGreaterThanOrEqual(2900);
    expect(r.watched()).toEqual([]);
  });

  test("a call past the limit takes no slot, and its outcome frees none", async () => {
    const r = watchedRepo(HEAVY);
    const end = (session_id: string, tool_use_id: string) =>
      r.send({
        hook_event_name: "PostToolUse",
        session_id,
        tool_use_id,
        tool_name: "Bash",
        tool_input: heavy,
        tool_response: {},
      });
    await r.call("Bash", heavy, { session_id: "a", tool_use_id: "a1" });
    const held = r.leases();
    expect(held).toContain("heavy");
    await r.call("Bash", heavy, { session_id: "b", tool_use_id: "b1" });
    expect(r.leases()).toBe(held);
    await end("b", "b1");
    // a1 still holds the only slot.
    await r.call("Bash", heavy, { session_id: "c", tool_use_id: "c1" });
    expect(r.watched()).toHaveLength(2);
    await end("a", "a1");
    await r.call("Bash", heavy, { session_id: "d", tool_use_id: "d1" });
    expect(r.watched()).toHaveLength(2);
  });

  test("a full session limit watches every call of the session it would keep out", async () => {
    const r = watchedRepo(limited("sessions"));
    await r.call("Bash", { command: "ls" }, { session_id: "a" });
    for (const command of ["ls", "pwd"])
      expect(
        decision(await r.call("Bash", { command }, { session_id: "b" })),
      ).toBe("allow");
    expect(r.watched()).toMatchObject([
      { reason: "limit", rule: "one-at-a-time" },
      { reason: "limit", rule: "one-at-a-time" },
    ]);
  });

  test("a limit only a control plane counts goes ahead too", async () => {
    const r = watchedRepo(limited("runs"));
    expect(decision(await r.call("Bash", { command: "ls" }))).toBe("allow");
    expect(r.watched()).toMatchObject([
      { reason: "limit", rule: "one-at-a-time" },
    ]);
  });

  test("a full limit is the reason before a rule that would deny too, as enforcement answers", async () => {
    const r = watchedRepo(`${HEAVY}- rule: No fast suites
  id: no-fast
  command: { prefix: ./heavy.sh --fast }
  effect: deny
`);
    const fast = { command: "./heavy.sh --fast" };
    // A call the rules would deny holds no slot, as when enforced.
    await r.call("Bash", fast, { session_id: "a" });
    await r.call("Bash", heavy, { session_id: "b" });
    await r.call("Bash", fast, { session_id: "c" });
    expect(r.watched()).toMatchObject([
      { reason: "rule", rule: expect.stringMatching(/^no-fast/) },
      { reason: "limit", rule: "heavy" },
    ]);
  });

  test("a session start isn't told its calls will be denied", async () => {
    const r = watchedRepo(limited("sessions"));
    await r.call("Bash", { command: "ls" }, { session_id: "a" });
    const started = await r.send({
      hook_event_name: "SessionStart",
      session_id: "b",
      source: "startup",
    });
    expect(started.stdout).toBe("");
  });
});

describe("a path lock in audit mode", () => {
  test("a change it would refuse goes ahead, recorded with the call", async () => {
    const r = watchedRepo(`
- required_engine_version: 6
- rule: Write files
  tool: files
  operation: file.write
  resource: { kind: file, match: any }
  effect: allow
- path_lock: Migrations one run at a time
  id: migrations
  exclusive_paths: ["db/migrations/**"]
`);
    const write = (path: string) =>
      r.call("Write", { file_path: join(r.repo, path), content: "a" });
    expect(decision(await write("db/migrations/1.sql"))).toBe("allow");
    await write("src/app.ts");
    expect(r.watched()).toMatchObject([
      {
        operation: "file.write",
        outcome: "deny",
        reason: "path_lock",
        rule: "migrations",
      },
    ]);
    expect(r.events().filter((e) => e.type === "action")).toMatchObject([
      { outcome: "allow", change: true },
      { outcome: "allow", change: true },
    ]);
  });
});

describe("what still holds in audit mode", () => {
  /** The run the calls so far were recorded in. */
  const runOf = (r: ReturnType<typeof watchedRepo>) =>
    readRuns(r.ledger)[0]!.run;

  test("a run a person stopped is denied", async () => {
    const r = watchedRepo(HEAVY);
    await r.call("Bash", { command: "ls" });
    stopInLedger(r.ledger, runOf(r), {
      reason: "Wrong branch",
      at: new Date(),
    });
    const answer = await r.call("Bash", { command: "ls" });
    expect(decision(answer)).toBe("deny");
    expect(answer.stdout).toContain("Wrong branch");
    expect(r.watched()).toEqual([]);
  });

  test("a run too long to decide on isn't denied for its length, and its stop still holds", async () => {
    const r = watchedRepo(HEAVY);
    await r.call("Bash", { command: "ls" });
    const run = runOf(r);
    const file = runFile(r.ledger, run);
    appendFileSync(file, readFileSync(file, "utf8").repeat(MAX_EVENTS));
    expect(decision(await r.call("Bash", { command: "ls" }))).toBe("allow");
    const event = {
      type: "run.stopped",
      at: new Date().toISOString(),
      by: "person",
      reason: "Wrong branch",
    } as const;
    record(r.ledger, run, event);
    expect(decision(await r.call("Bash", { command: "ls" }))).toBe("deny");
  });

  test("a run whose ledger can't say whether it is stopped is denied", async () => {
    const r = watchedRepo(HEAVY);
    await r.call("Bash", { command: "ls" });
    writeFileSync(runFile(r.ledger, runOf(r)), "invalid ledger line\n");
    expect(decision(await r.call("Bash", { command: "ls" }))).toBe("deny");
  });
});
