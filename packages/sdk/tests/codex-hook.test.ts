// Codex's subagent events as a run's steps, end to end through
// `nodrail-policy hook --host codex` in a scratch git repository, with the
// payloads Codex 0.172.0 sends (tests/fixtures/codex, read from its source).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { codexStepEvent } from "../src/codex-hook.ts";
import { TURN } from "../src/codex-turns.ts";
import { hostEvent } from "../src/hook-host-event.ts";
import { cli } from "./run-cli.ts";
import { hookAnswer, ledgerEvents } from "./support/hook-answers.ts";

const fixtures = join(import.meta.dirname, "fixtures", "codex");
const fixture = (name: string) =>
  JSON.parse(readFileSync(join(fixtures, `${name}.json`), "utf8")) as Record<
    string,
    unknown
  >;
const read = (event: string | null) =>
  event === null ? null : (JSON.parse(event) as Record<string, unknown>);

const RULES = `
- required_engine_version: 3
- rule: Start agents on Codex
  tool: codex
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
- rule: Wait for agents on Codex
  tool: codex
  operation: wait_agent
  resource: { kind: tool, match: any }
  effect: allow
- gate: Reviewed and tested before shipping
  id: reviewed
  tool: codex
  operation: agent
  resource: { kind: agent, match: exact, value: shipper }
  requires:
    - { agent: reviewer, verdict: pass }
    - { agent: qa, verdict: pass }
  otherwise: deny
`;

/** Handing a child more work, or a message, allowed. */
const HAND_ON = `
- rule: Hand agents more work on Codex
  tool: codex
  operation: send_input
  resource: { kind: tool, match: any }
  effect: allow
- rule: Message agents on Codex
  tool: codex
  operation: send_message
  resource: { kind: tool, match: any }
  effect: allow
- rule: Run commands
  tool: shell
  operation: exec
  resource: { kind: command, match: any }
  effect: allow
`;

/** A review that must come after the last build, as a gate's since says. */
const SINCE_RULES = `
- required_engine_version: 3
- list: builders
  items: [dev]
- rule: Start agents on Codex
  tool: codex
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
${HAND_ON}- gate: Reviewed after the last build
  id: reviewed
  tool: codex
  operation: agent
  resource: { kind: agent, match: exact, value: shipper }
  requires:
    - { agent: reviewer, verdict: pass, since: { list: builders } }
  otherwise: deny
`;

const CONTRACT_RULES = `
- required_engine_version: 4
- contracts:
    shapes:
      review:
        properties:
          verdict: { values: [ship, fix-first], role: verdict }
    receipts:
      reviewer: { shape: review }
${HAND_ON}- rule: Start agents on Codex
  tool: codex
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
- gate: Reviewed before shipping
  id: reviewed
  tool: codex
  operation: agent
  resource: { kind: agent, match: exact, value: shipper }
  requires:
    - { agent: reviewer, verdict: ship }
  otherwise: deny
`;

const CUSTOM_TEAM_RULES = `
- required_engine_version: 4
- contracts:
    shapes:
      delivery-review:
        properties:
          verdict: { values: [approved, changes-requested], role: verdict }
    receipts:
      approver: { shape: delivery-review }
- rule: Start custom agents
  tool: codex
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
- gate: Approved before publishing
  id: approved-before-publish
  tool: codex
  operation: agent
  resource: { kind: agent, match: exact, value: publisher }
  requires:
    - { agent: approver, verdict: approved }
  otherwise: deny
`;

function scratch(rules = RULES) {
  const repo = mkdtempSync(join(tmpdir(), "nodrail-codex-"));
  spawnSync("git", ["init", "-q", "-b", "feature/codex"], { cwd: repo });
  const file = join(repo, "rules.yaml");
  writeFileSync(file, rules);
  return { repo, file, ledger: join(repo, ".git", "nodrail", "runs") };
}

type Child = { id: string; type: string };

/** A Codex session sending its hook events, as fixtures with this repo's cwd. */
function session(repo: string, file: string) {
  const send = (name: string, fields: object = {}) =>
    cli(
      ["hook", file, "--host", "codex"],
      JSON.stringify({ ...fixture(name), cwd: repo, ...fields }),
    );
  const child = ({ id, type }: Child) => ({ agent_id: id, agent_type: type });
  let calls = 0;
  return {
    send,
    // Each call is a new one: a call id seen before is answered as before.
    spawn: (type: string) =>
      send("spawn-agent-post-tool-use", {
        hook_event_name: "PreToolUse",
        tool_use_id: `call_spawn_${++calls}`,
        tool_input: { agent_type: type, message: "go" },
        tool_response: undefined,
      }),
    start: (agent: Child) => send("subagent-start", child(agent)),
    // The child's own prompt: a turn starting.
    turn: (agent: Child) => send("user-prompt-submit", child(agent)),
    // The parent handing a child more work, naming it as it likes.
    hand: (target: string, tool = "send_input") =>
      send("spawn-agent-post-tool-use", {
        hook_event_name: "PreToolUse",
        tool_name: tool,
        tool_use_id: `call_send_${++calls}`,
        tool_input: { target, message: "check the fix too" },
        tool_response: undefined,
      }),
    // A child's own call: the child at work.
    act: (agent: Child) =>
      send("spawn-agent-post-tool-use", {
        ...child(agent),
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: `call_shell_${++calls}`,
        tool_input: { command: "git diff" },
        tool_response: undefined,
      }),
    stop: (agent: Child, message: string | null) =>
      send("subagent-stop", {
        ...child(agent),
        last_assistant_message: message,
      }),
  };
}

const receipt = (verdict: string) =>
  `Done.\n\n\`\`\`nodrail-receipt\nverdict: ${verdict}\n\`\`\`\n`;

const steps = (ledger: string) =>
  ledgerEvents(ledger).filter((event) =>
    String(event.type).startsWith("step."),
  );

const ONE_HEAVY = `
- required_engine_version: 12
- rule: Heavy
  command: { prefix: ./heavy.sh }
  effect: allow
- run_limit: One heavy at a time
  id: one-heavy
  max_active_runs: 1
  count: calls
  command: { prefix: ./heavy.sh }
`;

describe("a run limit that counts calls on Codex", () => {
  /** Two sessions in one clone, each asking for the one slot. */
  function two() {
    const { repo, file } = scratch(ONE_HEAVY);
    const s = session(repo, file);
    const heavy = (who: string, id: string, fields: object = {}) =>
      s.send("spawn-agent-post-tool-use", {
        hook_event_name: "PreToolUse",
        session_id: who,
        tool_name: "Bash",
        tool_use_id: id,
        tool_input: { command: "./heavy.sh" },
        tool_response: undefined,
        ...fields,
      });
    const refused = async (id: string) =>
      (await heavy("b", id)).stdout.includes("1 of 1 calls are active");
    return { s, heavy, refused };
  }

  // A command that outlives its call's wait sends no PostToolUse, and runs
  // on past its turn: seen live on Codex 0.174.0.
  test("a command still running when its turn ends, and at the next prompt, keeps its slot", async () => {
    const { s, heavy, refused } = two();
    expect((await heavy("a", "a1")).stdout).not.toContain("deny");
    const root = {
      session_id: "a",
      agent_id: undefined,
      agent_type: undefined,
    };
    await s.send("stop", root);
    expect(await refused("b1")).toBe(true);
    await s.send("user-prompt-submit", root);
    expect(await refused("b2")).toBe(true);
    // The agent waited for it: its outcome, with the first call's own id.
    await heavy("a", "a1", {
      hook_event_name: "PostToolUse",
      tool_response: "done",
    });
    expect(await refused("b3")).toBe(false);
  });

  test("a subagent's stop keeps the slot of a command it left running", async () => {
    const { s, heavy, refused } = two();
    const child = { session_id: "a", agent_id: "r1", agent_type: "reviewer" };
    expect((await heavy("a", "a1", child)).stdout).not.toContain("deny");
    await s.send("subagent-stop", child);
    expect(await refused("b1")).toBe(true);
  });
});

/** A gated run with a reviewer and a QA child to spawn. */
function gated(rules = RULES) {
  const { repo, file, ledger } = scratch(rules);
  return {
    s: session(repo, file),
    ledger,
    reviewer: { id: "r1", type: "reviewer" },
    qa: { id: "q1", type: "qa" },
  };
}

/** The reviewer r1's steps, as recorded. */
const reviewerSteps = (ledger: string) =>
  steps(ledger)
    .filter((event) => String(event.step).startsWith("r1"))
    .map((event) => [event.type, event.step]);

const shipping = async (s: ReturnType<typeof session>) =>
  hookAnswer((await s.spawn("shipper")).stdout).permissionDecision;

describe("codexStepEvent", () => {
  test("a child's start keeps its thread id and the type it was spawned as", () => {
    const start = fixture("subagent-start");
    expect(read(codexStepEvent(JSON.stringify(start)))).toEqual({
      hook_event_name: "SubagentStart",
      session_id: start.session_id,
      cwd: start.cwd,
      agent_id: start.agent_id,
      agent_type: "reviewer",
    });
  });

  test("a child's stop carries its final message, or says it had none", () => {
    const stop = fixture("subagent-stop");
    expect(read(codexStepEvent(JSON.stringify(stop)))).toEqual({
      hook_event_name: "SubagentStop",
      session_id: stop.session_id,
      cwd: stop.cwd,
      agent_id: stop.agent_id,
      agent_type: "reviewer",
      last_assistant_message: stop.last_assistant_message,
      [TURN]: "stop",
    });
    const none = read(
      codexStepEvent(JSON.stringify(fixture("subagent-stop-no-message"))),
    );
    expect(none).toMatchObject({ agent_id: stop.agent_id });
    expect(none).toHaveProperty("last_assistant_message", null);
  });

  test("names the step by agent_type alone, whatever else the event says", () => {
    const event = { ...fixture("subagent-stop"), agent_name: "shipper" };
    expect(read(codexStepEvent(JSON.stringify(event)))).not.toHaveProperty(
      "agent_name",
    );
  });

  test.each(["stop", "spawn-agent-post-tool-use", "wait-agent-post-tool-use"])(
    "%s is no step",
    (name) => expect(codexStepEvent(JSON.stringify(fixture(name)))).toBeNull(),
  );

  test.each([
    ["no agent_id", { agent_id: undefined }],
    ["an empty agent_id", { agent_id: "" }],
    ["a numeric agent_id", { agent_id: 7 }],
    ["no agent_type", { agent_type: undefined }],
    ["a blank agent_type", { agent_type: "  " }],
    ["a message that isn't text", { last_assistant_message: { text: "x" } }],
    ["no message field", { last_assistant_message: undefined }],
  ])("a stop with %s stays a step but names no agent", (_, change) => {
    const event = read(
      codexStepEvent(
        JSON.stringify({ ...fixture("subagent-stop"), ...change }),
      ),
    );
    expect(event).toMatchObject({ hook_event_name: "SubagentStop" });
    expect(event).not.toHaveProperty("agent_id");
    expect(event).not.toHaveProperty("agent_type");
    expect(event).not.toHaveProperty("last_assistant_message");
  });

  test("anything that isn't an event object is no step", () => {
    for (const text of ["", "not json", "[]", "null", '"SubagentStop"'])
      expect(codexStepEvent(text)).toBeNull();
  });

  test("only `--host codex` reads events Codex's way", () => {
    const odd = JSON.stringify({ ...fixture("subagent-stop"), agent_type: 3 });
    expect(read(hostEvent(odd, "codex", {}).step)).not.toHaveProperty(
      "agent_id",
    );
    // Claude Code's own events go on as they are.
    expect(hostEvent(odd, undefined, {}).step).toBe(odd);
  });
});

describe("receipt gates through the Codex hook", { timeout: 30_000 }, () => {
  test("the gate opens once each child it needs stopped with a passing receipt", async () => {
    const { s, ledger } = gated();
    expect(await shipping(s)).toBe("deny");

    // Two children at once, their events interleaved.
    const reviewer = { id: "019a-r1", type: "reviewer" };
    const qa = { id: "019a-q1", type: "qa" };
    await s.start(reviewer);
    await s.start(qa);
    await s.stop(qa, receipt("pass"));
    expect(await shipping(s)).toBe("deny");
    await s.stop(reviewer, receipt("pass"));
    expect(await shipping(s)).toBe("allow");

    expect(steps(ledger)).toEqual([
      expect.objectContaining({
        type: "step.started",
        step: "019a-r1",
        agent: "reviewer",
      }),
      expect.objectContaining({
        type: "step.started",
        step: "019a-q1",
        agent: "qa",
      }),
      expect.objectContaining({
        type: "step.finished",
        step: "019a-q1",
        verdict: "pass",
      }),
      expect.objectContaining({
        type: "step.finished",
        step: "019a-r1",
        verdict: "pass",
      }),
    ]);
  });

  test("without a receipt, or with a failing one, the gate stays shut", async () => {
    const { s, reviewer, qa } = gated();
    await s.start(reviewer);
    await s.stop(reviewer, "Looks good to me.");
    await s.start(qa);
    await s.stop(qa, null);
    expect(await shipping(s)).toBe("deny");
    await s.start({ id: "r2", type: "reviewer" });
    await s.stop({ id: "r2", type: "reviewer" }, receipt("fail"));
    expect(await shipping(s)).toBe("deny");
  });

  test("a child's later turn that ends without a receipt shuts the gate again", async () => {
    const { s, reviewer, qa } = gated();
    for (const child of [reviewer, qa]) {
      await s.start(child);
      await s.stop(child, receipt("pass"));
    }
    expect(await shipping(s)).toBe("allow");
    // send_input gave the reviewer another turn; its last word counts.
    await s.stop(reviewer, "Actually, I found a problem.");
    expect(await shipping(s)).toBe("deny");
  });

  test("a stop with no start before it meets no gate", async () => {
    const { s } = gated();
    await s.stop({ id: "r1", type: "reviewer" }, receipt("pass"));
    await s.start({ id: "q1", type: "qa" });
    await s.stop({ id: "q1", type: "qa" }, receipt("pass"));
    expect(await shipping(s)).toBe("deny");
  });

  test("an event Codex didn't shape so records nothing and blocks nothing", async () => {
    const { s, ledger } = gated();
    const start = await s.send("subagent-start", { agent_type: undefined });
    const stop = await s.send("subagent-stop", {
      agent_type: 42,
      last_assistant_message: receipt("pass"),
    });
    for (const answer of [start, stop]) {
      expect(answer.code).toBe(0);
      expect(answer.stdout).toBe("");
    }
    expect(steps(ledger)).toEqual([]);
    expect(await shipping(s)).toBe("deny");
  });

  test("neither the root's Stop nor wait_agent's result finishes a step", async () => {
    const { s, ledger } = gated();
    const reviewer = {
      id: "019a7e2d-0b11-7c33-a1f0-77e2d5c4b3a2",
      type: "reviewer",
    };
    const qa = { id: "019a7e2d-0b12-7c33-a1f0-77e2d5c4b3a3", type: "qa" };
    await s.start(reviewer);
    await s.start(qa);
    // Both results say pass; neither is the child's own stop.
    expect((await s.send("wait-agent-post-tool-use")).code).toBe(0);
    const stop = await s.send("stop");
    expect(stop.code).toBe(0);
    expect(stop.stdout).toBe("");
    expect(steps(ledger).map((event) => event.type)).toEqual([
      "step.started",
      "step.started",
    ]);
    expect(await shipping(s)).toBe("deny");
  });

  test("a stop never answers Codex with a refusal, so a child is never sent back", async () => {
    const { s } = gated();
    const answer = await s.stop(
      { id: "r1", type: "reviewer" },
      receipt("pass"),
    );
    expect(answer).toMatchObject({ code: 0, stdout: "" });
  });
});

describe(
  "declared receipts through the Codex hook",
  { timeout: 30_000 },
  () => {
    test("only a receipt that follows the contract opens the gate", async () => {
      const { s, ledger } = gated(CONTRACT_RULES);
      const first = { id: "r1", type: "reviewer" };
      await s.start(first);
      await s.stop(first, receipt("maybe"));
      expect(await shipping(s)).toBe("deny");
      expect(steps(ledger).at(-1)).toMatchObject({
        type: "step.finished",
        receipt: { state: "invalid" },
      });

      const second = { id: "r2", type: "reviewer" };
      await s.start(second);
      await s.stop(second, receipt("ship"));
      expect(await shipping(s)).toBe("allow");
    });

    test("custom agent names and verdict values use the same Codex receipt path", async () => {
      const { repo, file, ledger } = scratch(CUSTOM_TEAM_RULES);
      const s = session(repo, file);
      const approver = { id: "approval-thread", type: "approver" };

      expect(
        hookAnswer((await s.spawn("publisher")).stdout).permissionDecision,
      ).toBe("deny");
      await s.start(approver);
      await s.stop(approver, receipt("approved"));
      expect(
        hookAnswer((await s.spawn("publisher")).stdout).permissionDecision,
      ).toBe("allow");
      expect(steps(ledger)).toContainEqual(
        expect.objectContaining({
          type: "step.finished",
          step: "approval-thread",
          agent: "approver",
          verdict: "approved",
        }),
      );

      const second = { id: "approval-thread-2", type: "approver" };
      await s.start(second);
      await s.stop(second, receipt("changes-requested"));
      expect(
        hookAnswer((await s.spawn("publisher")).stdout).permissionDecision,
      ).toBe("deny");
    });

    test("a child that ended with no message has a missing receipt", async () => {
      const { s, ledger } = gated(CONTRACT_RULES);
      const reviewer = { id: "r1", type: "reviewer" };
      await s.start(reviewer);
      await s.stop(reviewer, null);
      expect(steps(ledger).at(-1)).toMatchObject({
        type: "step.finished",
        receipt: { state: "missing" },
      });
      // Another turn is another step: the latest one decides.
      await s.stop(reviewer, receipt("ship"));
      expect(await shipping(s)).toBe("allow");
    });

    test.each([
      ["a later fix-first shuts the gate a pass opened", ["ship", "fix-first"]],
      [
        "a later pass opens the gate a fix-first held",
        ["fix-first", "ship", "fix-first"],
      ],
    ])("a re-tasked reviewer: %s", async (_, verdicts) => {
      const { s, ledger, reviewer } = gated(CONTRACT_RULES);
      await s.start(reviewer);
      for (const [turn, verdict] of verdicts.entries()) {
        // send_input gives it another turn, which starts with its prompt.
        if (turn > 0) await s.turn(reviewer);
        await s.stop(reviewer, receipt(verdict));
        expect(await shipping(s)).toBe(verdict === "ship" ? "allow" : "deny");
      }
      // Each later turn opened a step of its own before it finished.
      expect(
        steps(ledger).map((event) => [event.type, event.step, event.verdict]),
      ).toEqual(
        verdicts.flatMap((verdict, turn) => {
          const step = turn === 0 ? "r1" : `r1#${turn + 1}`;
          return [
            ["step.started", step, undefined],
            ["step.finished", step, verdict],
          ];
        }),
      );
    });
  },
);

describe("a re-tasked Codex child's turns", { timeout: 30_000 }, () => {
  /** The reviewer's first turn passed, opening the gate. */
  async function reviewed() {
    const rig = gated(SINCE_RULES);
    await rig.s.start(rig.reviewer);
    await rig.s.stop(rig.reviewer, receipt("pass"));
    expect(await shipping(rig.s)).toBe("allow");
    const dev = { id: "d1", type: "dev" };
    // A builder's whole step: work a later review must come after.
    const build = async () => {
      await rig.s.start(dev);
      await rig.s.stop(dev, "Built it.");
    };
    return { ...rig, build };
  }

  test("work between turns, with the later turn's start unseen: shut", async () => {
    const { s, ledger, reviewer, build } = await reviewed();
    await build();
    // An inter-agent message started the turn: no hook said so.
    await s.stop(reviewer, receipt("pass"));
    expect(await shipping(s)).toBe("deny");
    // Its finish is kept, with no start: it meets no gate.
    expect(steps(ledger).slice(-2)).toEqual([
      expect.objectContaining({ type: "step.finished", step: "d1" }),
      expect.objectContaining({ type: "step.finished", step: "r1#2" }),
    ]);
  });

  test("a turn its own prompt started, after the work: met", async () => {
    const { s, reviewer, build } = await reviewed();
    await build();
    await s.turn(reviewer);
    await s.stop(reviewer, receipt("pass"));
    expect(await shipping(s)).toBe("allow");
  });

  test("work during a turn its own prompt started: shut", async () => {
    const { s, reviewer, build } = await reviewed();
    await s.turn(reviewer);
    await build();
    await s.stop(reviewer, receipt("pass"));
    expect(await shipping(s)).toBe("deny");
  });

  test("the parent handing it work by thread id starts its turn", async () => {
    const { s, ledger, reviewer, build } = await reviewed();
    await build();
    expect(hookAnswer((await s.hand("r1")).stdout).permissionDecision).toBe(
      "allow",
    );
    // Its prompt as the turn starts changes nothing: the turn is open.
    await s.turn(reviewer);
    await s.stop(reviewer, receipt("pass"));
    expect(await shipping(s)).toBe("allow");
    expect(reviewerSteps(ledger)).toEqual([
      ["step.started", "r1"],
      ["step.finished", "r1"],
      ["step.started", "r1#2"],
      ["step.finished", "r1#2"],
    ]);
  });

  test("handing work to a child busy in an unseen turn starts nothing: shut", async () => {
    const { s, ledger, reviewer, build } = await reviewed();
    // An inter-agent message started a turn no hook saw; the child works in it.
    await s.act(reviewer);
    await build();
    expect(hookAnswer((await s.hand("r1")).stdout).permissionDecision).toBe(
      "allow",
    );
    // The stale turn's finish, its review from before the build.
    await s.stop(reviewer, receipt("pass"));
    expect(await shipping(s)).toBe("deny");
    expect(reviewerSteps(ledger)).toEqual([
      ["step.started", "r1"],
      ["step.finished", "r1"],
      ["step.finished", "r1#2"],
    ]);
  });

  test("send_message only queues a message: it starts no turn", async () => {
    const { s, ledger, reviewer, build } = await reviewed();
    await build();
    for (const tool of ["send_message", "collaborationsend_message"])
      expect(
        hookAnswer((await s.hand("r1", tool)).stdout).permissionDecision,
      ).toBe("allow");
    expect(steps(ledger).filter((event) => event.step === "r1#2")).toEqual([]);
    await s.stop(reviewer, receipt("pass"));
    expect(await shipping(s)).toBe("deny");
  });

  test("a later turn's start on an id too long to number records nothing", async () => {
    const { s, ledger } = gated(CONTRACT_RULES);
    const long = { id: `r${"x".repeat(199)}`, type: "reviewer" };
    await s.start(long);
    await s.stop(long, receipt("ship"));
    await s.turn(long);
    expect(steps(ledger).map((event) => [event.type, event.step])).toEqual([
      ["step.started", long.id],
      ["step.finished", long.id],
    ]);
  });

  test("handing work by nickname starts nothing: the turn's start stays unseen", async () => {
    const { s, reviewer, build } = await reviewed();
    await build();
    await s.hand("Ada");
    await s.stop(reviewer, receipt("pass"));
    expect(await shipping(s)).toBe("deny");
  });

  test("a later turn with nothing in between counts from the stop", async () => {
    const { s, reviewer } = gated(SINCE_RULES);
    await s.start(reviewer);
    await s.stop(reviewer, receipt("fail"));
    await s.stop(reviewer, receipt("pass"));
    expect(await shipping(s)).toBe("allow");
  });

  test("a child never seen to start opens no gate, however many turns", async () => {
    const { s, ledger, reviewer } = gated(CONTRACT_RULES);
    await s.turn(reviewer);
    await s.stop(reviewer, receipt("ship"));
    await s.stop(reviewer, receipt("ship"));
    expect(await shipping(s)).toBe("deny");
    expect(steps(ledger).map((event) => event.type)).not.toContain(
      "step.started",
    );
  });

  test("the root's own prompt is no turn: it stays a heartbeat", () => {
    const root = JSON.stringify({
      ...fixture("user-prompt-submit"),
      agent_id: undefined,
      agent_type: undefined,
    });
    expect(codexStepEvent(root)).toBeNull();
    expect(hostEvent(root, "codex", {}).step).toBe(root);
    const child = read(
      codexStepEvent(JSON.stringify(fixture("user-prompt-submit"))),
    );
    expect(child).toEqual({
      hook_event_name: "SubagentStart",
      session_id: fixture("user-prompt-submit").session_id,
      cwd: "/work/app",
      agent_id: "019a7e2d-0b11-7c33-a1f0-77e2d5c4b3a2",
      agent_type: "reviewer",
      [TURN]: "start",
    });
    // The prompt itself never leaves the adapter.
    expect(JSON.stringify(child)).not.toContain("Check the fix");
  });
});
