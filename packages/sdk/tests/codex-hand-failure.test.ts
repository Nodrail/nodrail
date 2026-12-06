// A Codex parent's hand-off that was allowed stays allowed when the child's
// next turn can't be recorded: the hook only warns.
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { runHook } from "../src/run-hook.ts";
import { compilePolicies } from "../src/yaml.ts";
import {
  hookAnswer,
  ledgerEvents,
  scratchRepo,
} from "./support/hook-answers.ts";

const failing = vi.hoisted(() => ({ start: false }));

vi.mock("../src/run-report.ts", async (original) => {
  const actual = await original<typeof import("../src/run-report.ts")>();
  return {
    ...actual,
    startStep: (...args: Parameters<typeof actual.startStep>) => {
      if (failing.start) throw new Error("the disk is full");
      return actual.startStep(...args);
    },
  };
});

const RULES = `- required_engine_version: 3
- rule: Hand agents more work on Codex
  tool: codex
  operation: send_input
  resource: { kind: tool, match: any }
  effect: allow
`;

describe("a Codex hand-off whose turn can't be recorded", () => {
  test("is still allowed, with a warning, and records no turn", () => {
    const { repo } = scratchRepo(RULES, "nodrail-codex-hand-", "feature/hand");
    const compiled = compilePolicies([{ name: "rules.yaml", text: RULES }]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const options = {
      document: compiled.document,
      now: new Date("2026-12-01T00:00:00Z"),
      unmatched: "deny" as const,
      host: "codex" as const,
    };
    const send = (fields: object) =>
      runHook(
        JSON.stringify({ session_id: "s1", cwd: repo, ...fields }),
        options,
        {},
      );
    const reviewer = { agent_id: "r1", agent_type: "reviewer" };
    send({ hook_event_name: "SubagentStart", ...reviewer });
    send({
      hook_event_name: "SubagentStop",
      ...reviewer,
      last_assistant_message: "Done.",
    });

    failing.start = true;
    const answer = send({
      hook_event_name: "PreToolUse",
      tool_name: "send_input",
      tool_use_id: "call_send_1",
      tool_input: { target: "r1", message: "check the fix too" },
    });
    failing.start = false;

    expect(hookAnswer(answer.stdout).permissionDecision).toBe("allow");
    expect(answer.stderr).toContain("wasn't recorded: Error: the disk is full");
    const events = ledgerEvents(join(repo, ".git", "nodrail", "runs"));
    expect(events.map((event) => [event.type, event.step])).toEqual([
      ["step.started", "r1"],
      ["step.finished", "r1"],
      ["action", null],
    ]);
  });
});
