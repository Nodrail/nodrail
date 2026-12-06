import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { hookCommand } from "../src/hook-command.ts";
import { compilePolicies } from "../src/yaml.ts";

// A grouped dispatch claim is taken before the rules decide. An exception
// on the way to the decision gives it back rather than leaking the slot.

vi.mock("../src/hook-evidence.ts", () => ({
  hookEvidence: async () => {
    throw new Error("evidence store unreadable");
  },
}));

const POLICY = `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- rule: Dispatch workers
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
- run_limit: One active task per customer
  id: one-per-customer
  max_active_runs: 1
  across: project
  group_by: { brief: customer_ref, missing: deny }
`;

test("an exception after the claim rolls it back", async () => {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-claim-")),
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q"], { cwd: root });
  const compiled = compilePolicies([{ name: "rules.yaml", text: POLICY }]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  const event = {
    hook_event_name: "PreToolUse",
    session_id: "s1",
    tool_use_id: "call-1",
    cwd: root,
    tool_name: "Agent",
    tool_input: {
      subagent_type: "worker",
      prompt: "```nodrail-brief\ncustomer_ref: acme\n```",
    },
  };
  await expect(
    hookCommand(
      { values: {}, now: new Date(), paths: [] },
      {
        env: { HOME: root, PATH: process.env.PATH },
        readStdin: async () => JSON.stringify(event),
        write: () => {},
        writeError: () => {},
      },
      async () => ({ document: compiled.document, policyDigest: null }),
    ),
  ).rejects.toThrow("evidence store unreadable");
  expect(
    existsSync(join(root, ".git", "nodrail", "dispatch-leases.json")),
  ).toBe(false);
});
