import { describe, expect, test } from "vitest";
import { stringify } from "yaml";
import { describeToolCall } from "../src/actions";
import { toDescriptor } from "../src/local-hook";
import { PAIRWISE_MEMBERS, teamRules, teamStarts } from "../src/project-team";
import { simulate } from "../src/simulator";
import { compilePolicies, SESSION_AGENT, type SetupTeam } from "../src/yaml";

const team = (
  size: number,
  handoffs: (from: number, to: number) => boolean,
  entry: string | null,
): SetupTeam => {
  const members = Array.from({ length: size }, (_, at) => `m${at + 1}`);
  return {
    name: "big",
    file: "team.yaml",
    entry,
    members,
    handoffs: members.flatMap((from, a) =>
      members.flatMap((to, b) => (handoffs(a, b) ? [{ from, to }] : [])),
    ),
  };
};

/**
 * The start rules as they were before they took lists: one rule for each
 * member, each member it could start, and each host. The oracle the new
 * rules must decide exactly like.
 */
function pairwiseStarts(setup: SetupTeam) {
  const hosts = [
    { tool: "claude-code", suffix: "" },
    { tool: "codex", suffix: " on Codex" },
  ];
  const items: unknown[] = [{ required_engine_version: 1 }];
  for (const from of setup.members) {
    const targets = new Set(
      setup.handoffs.filter((h) => h.from === from).map((h) => h.to),
    );
    for (const to of setup.members)
      for (const host of hosts)
        items.push({
          rule: `Team ${setup.name}: ${from} ${targets.has(to) ? "may" : "never"} start ${to}${host.suffix}`,
          agent: from,
          tool: host.tool,
          operation: "agent",
          resource: { kind: "agent", match: "exact", value: to },
          effect: targets.has(to) ? "allow" : "deny",
        });
  }
  if (setup.entry === null)
    for (const to of setup.members)
      for (const host of hosts)
        items.push({
          rule: `Team ${setup.name}: the session may start ${to}${host.suffix}`,
          agent: SESSION_AGENT,
          tool: host.tool,
          operation: "agent",
          resource: { kind: "agent", match: "exact", value: to },
          effect: "allow",
        });
  return stringify(items);
}

/** Only the start rules of what teamRules writes, to compare like for like. */
const startsOnly = (text: string) => {
  const compiled = compilePolicies([{ name: "team.yaml", text }]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  return {
    ...compiled.document,
    rules: compiled.document.rules.filter(
      (rule) => rule.operationKey === "agent",
    ),
  };
};

const compiled = (text: string) => {
  const result = compilePolicies([{ name: "team.yaml", text }]);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.document;
};

/** Starting `to` as `from`, as each host's hook describes it. */
const HOST_CALLS = {
  "Claude Code": (to: string) =>
    describeToolCall("Agent", { subagent_type: to, prompt: "go" })!,
  Codex: (to: string) =>
    describeToolCall(
      "spawn_agent",
      { agent_type: to, message: "go" },
      null,
      "codex",
    )!,
  // Copilot's hook hands its `task` on as Claude Code's Task.
  Copilot: (to: string) =>
    describeToolCall("Task", { subagent_type: to, prompt: "go" })!,
};

function decide(
  document: ReturnType<typeof compiled>,
  from: string,
  call: ReturnType<(typeof HOST_CALLS)["Codex"]>,
) {
  return simulate({
    document,
    descriptor: toDescriptor(call, { agent: from }),
    now: new Date("2026-11-30T00:00:00Z"),
  }).outcome;
}

describe("a Team's start rules", () => {
  test("up to 12 members they are the pairs they always were, so locks made before don't change", () => {
    const twelve = team(PAIRWISE_MEMBERS, (a, b) => b === a + 1, null);
    expect(
      stringify([{ required_engine_version: 1 }, ...teamStarts(twelve)]),
    ).toBe(pairwiseStarts(twelve));
    const thirteen = team(PAIRWISE_MEMBERS + 1, (a, b) => b === a + 1, null);
    expect(
      startsOnly(
        stringify([{ required_engine_version: 1 }, ...teamStarts(thirteen)]),
      ).rules.length,
    ).toBeLessThan(startsOnly(pairwiseStarts(thirteen)).rules.length);
  });

  test.each([null, "m1"])(
    "a 50-member team fits a policy's 500 rules (entry %s)",
    (entry) => {
      const big = team(50, (a, b) => b === a + 1 || b === 0, entry);
      const text = teamRules(big, { connections: [], agentConnections: null });
      const document = compiled(text);
      expect(document.rules.length).toBeLessThanOrEqual(500);
      // Linear in the members: two effects, two hosts, each member.
      expect(
        document.rules.filter((rule) => rule.operationKey === "agent").length,
      ).toBeLessThanOrEqual(50 * 2 * 2 + 2 * 2);
      expect(decide(document, "m7", HOST_CALLS.Codex("m8"))).toBe("allow");
      expect(decide(document, "m7", HOST_CALLS["Claude Code"]("m9"))).toBe(
        "deny",
      );
    },
  );

  test("more than 50 names in one list are split over rules", () => {
    const wide = team(60, (a) => a === 0, null);
    const document = compiled(
      teamRules(wide, { connections: [], agentConnections: null }),
    );
    expect(document.rules.length).toBeLessThanOrEqual(500);
    for (const to of ["m1", "m50", "m51", "m60"]) {
      expect(decide(document, "m1", HOST_CALLS.Copilot(to))).toBe("allow");
      expect(decide(document, "m2", HOST_CALLS.Codex(to))).toBe("deny");
      expect(decide(document, SESSION_AGENT, HOST_CALLS.Codex(to))).toBe(
        "allow",
      );
    }
  });

  test.each([
    ["no entry", null],
    ["an entry", "m3"],
  ])(
    "on a 12-member team with %s, every start decides as the pairwise rules did, on every host",
    (_, entry) => {
      // Handoffs in no simple pattern: some chains, a fan, a self-start.
      const twelve = team(
        12,
        (a, b) => (a * 7 + b * 3) % 5 === 0 || (a === 4 && b === 4),
        entry,
      );
      const before = startsOnly(pairwiseStarts(twelve));
      // The member form, forced on a team small enough for both.
      const after = startsOnly(
        stringify([
          { required_engine_version: 1 },
          ...teamStarts(twelve, "members"),
        ]),
      );
      expect(after.rules.length).toBeLessThan(before.rules.length);
      const callers = [...twelve.members, SESSION_AGENT, "stranger"];
      const started = [
        ...twelve.members,
        "stranger",
        "general-purpose",
        "default",
      ];
      let compared = 0;
      for (const from of callers)
        for (const to of started)
          for (const [host, call] of Object.entries(HOST_CALLS)) {
            const descriptor = call(to);
            expect(
              decide(after, from, descriptor),
              `${from} starts ${to} on ${host}`,
            ).toBe(decide(before, from, descriptor));
            compared++;
          }
      expect(compared).toBe(14 * 15 * 3);
    },
  );
});
