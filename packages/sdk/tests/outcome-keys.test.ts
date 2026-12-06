// An outcome is settled after its call: the events it records (a call's
// result) carry the run's shared keys, as the call's own decision did, when
// the hook has the repository's policy that declares them.
import { describe, expect, test } from "vitest";
import { compilePolicies } from "../src/compile.ts";
import { runHook, runOutcome } from "../src/run-hook.ts";
import type { RunEvent } from "../src/runs.ts";
import { scratchRepo } from "./support/hook-answers.ts";

const RULES = `- required_engine_version: 6
- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE], share: cloud }
      customer: { from: [env:NODRAIL_CUSTOMER] }
- rule: Shell
  tool: shell
  operation: command.compound
  resource: { kind: command, match: any }
  effect: allow
- rule: Look around
  command: { prefix: ls }
  effect: allow
- guard: Failing call breaker
  id: breaker
  failures: 3
`;

const event = (repo: string, name: string, id: string) =>
  JSON.stringify({
    hook_event_name: name,
    session_id: "s-1",
    cwd: repo,
    tool_name: "Bash",
    tool_input: { command: "ls missing" },
    tool_use_id: id,
  });

describe("an outcome's events", () => {
  test("carry the run's shared keys with the policy, and none without it", () => {
    const { repo } = scratchRepo(RULES, "nodrail-outcome-keys-", "feature/x");
    const compiled = compilePolicies([{ name: "rules.yaml", text: RULES }]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const env = {
      ...process.env,
      HOME: repo,
      NODRAIL_ISSUE: "ENG-4",
      NODRAIL_CUSTOMER: "acme",
    };
    const told: { type: string; keys: unknown }[] = [];
    const report = (
      _run: string,
      entry: RunEvent,
      _step: unknown,
      keys: unknown,
    ) => told.push({ type: entry.type, keys });
    const options = {
      document: compiled.document,
      now: new Date(),
      unmatched: "deny" as const,
      report,
    };
    runHook(event(repo, "PreToolUse", "c1"), options, env);
    told.length = 0;
    runOutcome(event(repo, "PostToolUseFailure", "c1"), options, env);
    expect(told).toEqual([{ type: "action.result", keys: { issue: "ENG-4" } }]);

    runHook(event(repo, "PreToolUse", "c2"), options, env);
    told.length = 0;
    const { document: _document, ...bare } = options;
    runOutcome(event(repo, "PostToolUseFailure", "c2"), bare, env);
    expect(told).toEqual([{ type: "action.result", keys: {} }]);
  });
});
