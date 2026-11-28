// Loop guards (engine level 6, document version 5): the shared conformance
// cases every engine must decide alike, compiling them from rule files, and
// what the document schema accepts.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { compilePolicies } from "../src/compile.ts";
import { guardStates, type LoopGuard } from "../src/loop-guard.ts";
import {
  documentV4,
  guardsOf,
  isAccountable,
  limitsOf,
  policyDocument,
  type PolicyDocument,
} from "../src/policies.ts";
import { renderPolicies } from "../src/render.ts";
import type { RunEvent } from "../src/runs.ts";
import { simulate } from "../src/simulator.ts";

type Case = {
  id: string;
  description: string;
  guards: LoopGuard[];
  history: RunEvent[];
  call: {
    tool: string;
    operation: string;
    input: string | null;
    agent: string;
  };
  expected: {
    outcome: "allow" | "deny";
    matchedRuleId?: string;
    explanation?: string;
    held: string[];
    streaks: Record<string, number>;
  };
};

const fixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/conformance-guards.json", import.meta.url),
    "utf8",
  ),
) as { version: 1; cases: Case[] };

/** A version 5 document that allows every call, so only its guards deny. */
const allowing = (guards: LoopGuard[]): PolicyDocument =>
  policyDocument.parse({
    version: 5,
    rules: [
      {
        id: "anything",
        name: "Anything",
        effect: "allow",
        agentKey: null,
        installationName: null,
        toolKey: "shell",
        operationKey: "command.run",
        resource: { kind: "command", match: "any" },
        conditions: [],
        expiresAt: null,
      },
    ],
    gates: [],
    budgets: [],
    limits: [],
    receipts: {},
    evidence: {},
    guards,
  });

const now = new Date("2026-11-28T10:00:00.000Z");

describe("loop guard conformance", () => {
  test("the fixture has the cases every engine runs", () => {
    expect(fixture.version).toBe(1);
    expect(fixture.cases.length).toBeGreaterThanOrEqual(20);
    expect(new Set(fixture.cases.map((c) => c.id)).size).toBe(
      fixture.cases.length,
    );
  });

  test.each(fixture.cases.map((c) => [c.id, c] as const))(
    "%s",
    (_id, { guards, history, call, expected }) => {
      const states = guardStates(guards, history, call);
      expect(states.filter((s) => s.held).map((s) => s.id)).toEqual(
        expected.held,
      );
      expect(Object.fromEntries(states.map((s) => [s.id, s.streak]))).toEqual(
        expected.streaks,
      );
      const decided = simulate({
        document: allowing(guards),
        descriptor: {
          agentId: "local-agent",
          installationId: "local-install",
          toolKey: call.tool,
          operationKey: call.operation,
          resourceKind: "command",
          resourceId: "ls",
          params: {},
        },
        now,
        run: { run: "conformance", step: null, events: history },
        call: { input: call.input, agent: call.agent },
      });
      expect(decided.outcome).toBe(expected.outcome);
      if (expected.outcome === "deny") {
        expect(decided.reason).toBe("guard");
        expect(decided.matchedRuleId).toBe(expected.matchedRuleId);
        expect(decided.explanation).toBe(expected.explanation);
      }
      expect(decided.guards?.map((g) => g.id)).toEqual(states.map((s) => s.id));
    },
  );

  test("without the call's digest and agent no guard is asked", () => {
    const [first] = fixture.cases.filter((c) => c.expected.outcome === "deny");
    const decided = simulate({
      document: allowing(first!.guards),
      descriptor: {
        agentId: "a",
        installationId: "i",
        toolKey: "shell",
        operationKey: "command.run",
        resourceKind: "command",
        resourceId: "ls",
        params: {},
      },
      now,
      run: { run: "r", step: null, events: first!.history },
    });
    expect(decided.outcome).toBe("allow");
    expect(decided.guards).toEqual([]);
  });

  test("a guard never allows what a rule denies, nor names itself then", () => {
    const [first] = fixture.cases.filter((c) => c.expected.outcome === "deny");
    const document = allowing(first!.guards);
    if (document.version !== 5) throw new Error("expected version 5");
    document.rules[0]!.effect = "deny";
    const decided = simulate({
      document,
      descriptor: {
        agentId: "a",
        installationId: "i",
        toolKey: "shell",
        operationKey: "command.run",
        resourceKind: "command",
        resourceId: "ls",
        params: {},
      },
      now,
      run: { run: "r", step: null, events: first!.history },
      call: first!.call,
    });
    expect(decided).toMatchObject({
      outcome: "deny",
      matchedRuleId: "anything",
      reason: "explicit_rule",
    });
  });
});

const compile = (text: string) =>
  compilePolicies([{ name: "rules.yaml", text }]);
const messages = (text: string) => {
  const result = compile(text);
  return result.ok ? [] : result.issues.map((issue) => issue.message);
};

const SHELL = `- rule: Shell
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
`;

describe("loop guards in rule files", () => {
  test("a guard compiles to version 5, with the roadmap's compiled form", () => {
    const result = compile(`- required_engine_version: 6
${SHELL}- guard: Same call again and again
  id: no-repeats
  repeats: 5
  tool: shell
  step_agent: Dev
  then: stop_run
- guard: Failing call breaker
  id: breaker
  failures: 3
`);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.document.version).toBe(5);
    const guards = guardsOf(result.document);
    // What a guard does once it denies; `then` is the file's own word.
    expect(guards.map((guard) => guard.then)).toEqual(["stop_run", "deny"]);
    expect(guards.map(({ then: _then, ...rest }) => rest)).toEqual([
      {
        id: "no-repeats",
        name: "Same call again and again",
        kind: "repeats",
        count: 5,
        tool: "shell",
        operation: null,
        agent: "dev",
      },
      {
        id: "breaker",
        name: "Failing call breaker",
        kind: "failures",
        count: 3,
        tool: null,
        operation: null,
        agent: null,
      },
    ]);
    expect(isAccountable(result.document)).toBe(true);
    expect(limitsOf(result.document)).toEqual([]);
  });

  test("a file without level 6 syntax compiles exactly as before", () => {
    const text = `- required_engine_version: 6\n${SHELL}`;
    const before = compile(SHELL);
    const after = compile(text);
    if (!before.ok || !after.ok) throw new Error("did not compile");
    expect(JSON.stringify(after.document)).toBe(
      JSON.stringify(before.document),
    );
    expect(after.document.version).toBe(1);
  });

  test("gates and budgets keep their meaning in version 5", () => {
    const result = compile(`- required_engine_version: 6
${SHELL}- gate: Review
  tool: files
  operation: file.write
  resource: { kind: path, match: any }
  requires: [{ agent: qa, verdict: pass }]
- budget: Calls
  per: run
  tool_calls: 10
- guard: Breaker
  failures: 2
`);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const { document } = result;
    if (document.version !== 5) throw new Error("expected version 5");
    expect(document.gates[0]!.requires).toEqual([
      {
        agent: "qa",
        verdicts: ["pass"],
        since: [],
        contract: null,
        where: [],
        authority: "agent-reported",
        subject: null,
      },
    ]);
    expect(document.budgets).toHaveLength(1);
    expect(document.guards[0]!.id).toBe("breaker");
  });

  test.each([
    [
      `- guard: G\n  repeats: 5\n`,
      'Guard "G": loop guards need required_engine_version: 6 in this file, so older engines refuse it.',
    ],
    [
      `- required_engine_version: 6\n- guard: G\n  repeats: 5\n  failures: 3\n`,
      'Guard "G" sets one of repeats or failures.',
    ],
    [
      `- required_engine_version: 6\n- guard: G\n  tool: shell\n`,
      'Guard "G" sets one of repeats or failures.',
    ],
    [
      `- required_engine_version: 6\n- guard: G\n  repeats: 1\n`,
      'Guard "G": repeats is a whole number from 2 to 100.',
    ],
    [
      `- required_engine_version: 6\n- guard: G\n  failures: 101\n`,
      'Guard "G": failures is a whole number from 2 to 100.',
    ],
    [
      `- required_engine_version: 6\n- guard: G\n  repeats: 2.5\n`,
      'Guard "G": repeats is a whole number from 2 to 100.',
    ],
    [
      `- required_engine_version: 6\n- guard: G\n  repeats: 3\n  then: ask\n`,
      'Guard "G": then is deny or stop_run.',
    ],
    [
      `- required_engine_version: 6\n- guard: G\n  repeats: 3\n  tool: Shell!\n`,
      'Guard "G": tool is a tool key, such as shell or files.',
    ],
    [
      `- required_engine_version: 6\n- guard: G\n  repeats: 3\n  operation: "run it"\n`,
      'Guard "G": operation is an operation key, such as command.run.',
    ],
    [
      `- required_engine_version: 6\n- guard: G\n  id: Not_A_Key\n  repeats: 3\n`,
      'Guard "G": id uses lowercase letters, digits, _ and -.',
    ],
    [
      `- required_engine_version: 6\n- guard: G\n  repeats: 3\n- guard: G\n  repeats: 4\n`,
      'guard "G" is already defined at rules.yaml:2. Use override to change it.',
    ],
  ])("refuses %j", (text, message) => {
    expect(messages(text)).toContain(message);
  });

  test("a guard can't share a rule's id", () => {
    expect(
      messages(`- required_engine_version: 6
${SHELL}- guard: G
  id: shell
  repeats: 3
`),
    ).toEqual([
      'Guard "G" id: Rule, gate, budget and guard ids must be unique within a policy document',
    ]);
  });

  test("an override replaces a guard's fields, and a guard can be switched off", () => {
    const result = compilePolicies([
      {
        name: "a.yaml",
        text: `- required_engine_version: 6\n${SHELL}- guard: G\n  repeats: 3\n- guard: Off\n  repeats: 3\n  enabled: false\n`,
      },
      {
        name: "b.yaml",
        text: `- required_engine_version: 6\n- guard: G\n  repeats: 9\n  override: { repeats: replace }\n`,
      },
    ]);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(guardsOf(result.document).map((g) => [g.id, g.count])).toEqual([
      ["g", 9],
    ]);
  });

  test("version 5 is refused by a version 4 reader, and never rendered half", () => {
    const result = compile(
      `- required_engine_version: 6\n${SHELL}- guard: G\n  repeats: 3\n`,
    );
    if (!result.ok) throw new Error("did not compile");
    expect(documentV4.safeParse(result.document).success).toBe(false);
    expect(() => renderPolicies(result.document)).toThrow(
      "A version 5 policy (evidence requirements, numeric budgets or loop guards) can't be rendered back to rule files yet; keep its rule files instead.",
    );
    expect(guardsOf({ version: 1, rules: [] })).toEqual([]);
  });

  test("the schema holds a guard to its compiled form", () => {
    const base = allowing([]);
    // A compiled guard from the conformance cases, changed one field at a time.
    const guard = fixture.cases[0]!.guards[0]!;
    const parse = (field?: string, value?: unknown) =>
      policyDocument.safeParse({
        ...base,
        guards: [field ? { ...guard, [field]: value } : guard],
      }).success;
    expect(parse()).toBe(true);
    expect(parse("count", 1)).toBe(false);
    expect(parse("count", 101)).toBe(false);
    expect(parse("kind", "loops")).toBe(false);
    expect(parse("then", "ask")).toBe(false);
    expect(parse("extra", true)).toBe(false);
  });
});
