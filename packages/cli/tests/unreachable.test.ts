// `unreachable: allow` (engine level 11) in the CLI: the lock asks for the
// level, the review shows each entry that goes ahead when the control plane
// can't answer, and `runs audit` and `status` read back what went ahead.
import { parse } from "yaml";
import { describe, expect, test } from "vitest";
import type { RunEvent } from "@nodrail/sdk";
import { auditOf, auditText } from "../src/commands/audit.ts";
import { project, RESOURCES } from "./support/setup-project.ts";

const FAILS_OPEN = `- required_engine_version: 11
- rule: Edit
  tool: files
  operation: file.edit
  resource: { kind: file, match: any }
  effect: allow
- run_limit: Two runs
  id: two-runs
  max_active_runs: 2
  across: environment
  unreachable: allow
`;

describe("unreachable: allow in a project", () => {
  test("the lock asks for engine level 11, and the review shows what goes ahead unanswered", async () => {
    const p = project({ ...RESOURCES, "policies/base.yaml": FAILS_OPEN });
    const locked = await p.run("policy", "lock");
    expect(locked.code, locked.err).toBe(0);
    expect(locked.out).toContain(
      "+ two-runs: goes ahead uncounted when the control plane can't answer (unreachable: allow)",
    );
    expect(parse(p.read("nodrail.lock.yaml")).engine).toBe(11);
    const plain = project();
    await plain.run("policy", "lock");
    expect(parse(plain.read("nodrail.lock.yaml")).engine).toBeLessThan(11);
  });
});

describe("runs audit", () => {
  const at = new Date().toISOString();
  const event = (entries: string[], agent = "main"): RunEvent => ({
    type: "run.unreachable",
    step: null,
    agent,
    at,
    key: "claude-code:t1",
    tool: "outbox",
    operation: "publish",
    entries,
  });
  const action: RunEvent = {
    type: "action",
    step: null,
    agent: "main",
    at,
    tool: "outbox",
    operation: "publish",
    outcome: "allow",
  } as RunEvent;

  test("groups the calls that went ahead unanswered by the entries they went past", () => {
    const audit = auditOf(
      [
        {
          run: "r1",
          events: [
            event(["daily", "two-runs"]),
            action,
            event(["two-runs", "daily"], "worker"),
            action,
            event([]),
            action,
          ],
        },
      ] as never,
      "7d",
      new Date(),
    );
    expect(audit.total).toBe(0);
    expect(audit.unreachable).toEqual({
      total: 3,
      groups: [
        expect.objectContaining({
          entries: ["daily", "two-runs"],
          calls: 2,
          agents: ["main", "worker"],
          operations: ["outbox publish"],
        }),
        expect.objectContaining({ entries: [], calls: 1 }),
      ],
    });
    const text = auditText(audit);
    expect(text).toContain(
      "3 calls went ahead while the control plane couldn't answer (unreachable: allow)",
    );
    expect(text).toContain("daily, two-runs");
    expect(text).toContain("stop and pause unconfirmed");
    // Enforced, nothing was watched: no watch-mode wording.
    expect(text).not.toContain("would have been denied");
    expect(text).not.toContain("Audit mode records only");
  });
});
