// A Team larger than the pairwise start rules ever fit (12 members): its
// policy compiles, and each host's hook decides starts by its handoffs.
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { fakeIo } from "./support/fake-io.ts";
import { project, windows } from "./support/setup-project.ts";

const api = "apiVersion: nodrail.com/v1alpha1";
const SIZE = 33;
const NAMES = Array.from({ length: SIZE }, (_, at) => `m${at + 1}`);

/** m1 hands off to m2, m2 to m3, and so on; no entry. */
const files = {
  "nodrail.yaml":
    "kind: nodrail.project/v1\nruntime: claude-code\nresources: ./team.yaml\nimports:\n  - ./rules.yaml\n",
  "rules.yaml":
    "- rule: Read files\n  tool: files\n  operation: file.read\n  resource: { kind: file, match: any }\n  effect: allow\n",
  "team.yaml": [
    ...NAMES.map(
      (name) =>
        `${api}\nkind: Agent\nmetadata: { name: ${name} }\nspec: { description: Agent ${name}. }\n`,
    ),
    `${api}\nkind: Team\nmetadata: { name: big }\nspec:\n  members: [${NAMES.join(", ")}]\n  handoffs:\n${NAMES.slice(
      0,
      -1,
    )
      .map((from, at) => `    - { from: ${from}, to: ${NAMES[at + 1]} }`)
      .join("\n")}\n`,
  ].join("---\n"),
};

/** Each host's own event for `from` starting `to`. */
const EVENTS = {
  "claude-code": (cwd: string, from: string | null, to: string) => ({
    session_id: "s",
    cwd,
    hook_event_name: "PreToolUse",
    tool_name: "Agent",
    tool_input: { subagent_type: to, prompt: "go" },
    ...(from ? { agent_type: from } : {}),
  }),
  codex: (cwd: string, from: string | null, to: string) => ({
    session_id: "s",
    cwd,
    hook_event_name: "PreToolUse",
    tool_name: "spawn_agent",
    tool_input: { agent_type: to, message: "go" },
    ...(from ? { agent_type: from } : {}),
  }),
  copilot: (cwd: string, from: string | null, to: string) => ({
    sessionId: "s",
    cwd,
    toolCallId: "t",
    toolName: "task",
    toolArgs: { agent_type: to, prompt: "go" },
    ...(from ? { agentType: from } : {}),
  }),
};

describe.skipIf(windows)(`a Team of ${SIZE} members`, () => {
  test("locks and applies within a policy's 500 rules", async () => {
    const p = project(files);
    const locked = await p.run("policy", "lock");
    expect(locked.err).toBe("");
    expect(locked.code).toBe(0);
    expect((await p.run("apply", "--yes")).code).toBe(0);
  });

  test.each(Object.keys(EVENTS) as (keyof typeof EVENTS)[])(
    "on %s, a member starts only whom it hands off to, and the session any member",
    async (host) => {
      const p = project(files);
      expect((await p.run("policy", "lock")).code).toBe(0);
      expect((await p.run("apply", "--yes")).code).toBe(0);
      const decide = async (from: string | null, to: string) => {
        const t = fakeIo({
          cwd: p.cwd,
          home: p.home,
          env: { ...p.env, NODRAIL_LEDGER: join(p.cwd, ".ledger") },
          stdin: JSON.stringify(EVENTS[host](p.cwd, from, to)),
        });
        const code = await t.run(
          "policy",
          "hook",
          join(p.cwd, ".nodrail/effective.yaml"),
          "--host",
          host,
        );
        expect(code).toBe(0);
        const out = t.stdout();
        if (out === "") return "allow";
        const answer = JSON.parse(out) as {
          hookSpecificOutput?: { permissionDecision: string };
          permissionDecision?: string;
        };
        return (
          answer.hookSpecificOutput?.permissionDecision ??
          answer.permissionDecision
        );
      };
      expect(await decide("m1", "m2")).toBe("allow");
      expect(await decide("m32", "m33")).toBe("allow");
      expect(await decide("m1", "m3")).toBe("deny");
      expect(await decide("m33", "m1")).toBe("deny");
      expect(await decide("m5", "m5")).toBe("deny");
      expect(await decide(null, "m17")).toBe("allow");
    },
  );
});
