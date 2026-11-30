// The permission diff checked against the evaluator itself. For any two
// policies, every call is decided before and after; what the reviewer is told
// must not contradict what actually changed. In particular, a call that a
// deny or a gate blocked and that is now allowed must never go unflagged.
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type { PolicyDocument, PolicyGate, PolicyRule } from "../src/policies";
import { simulate } from "../src/simulator";
import { permissionChanges, type PermissionChange } from "../src/yaml";
import { stepEvents, type Step } from "./support/run-events";

const now = new Date("2026-11-10T12:00:00.000Z");

const resource = fc.constantFrom<PolicyRule["resource"]>(
  { kind: "r", match: "any" },
  { kind: "r", match: "exact", value: "r1" },
  { kind: "r", match: "exact", value: "r2" },
  { kind: "r", match: "prefix", value: "r1" },
  { kind: "r", match: "prefix", value: "r" },
);
const conditions = fc.constantFrom<PolicyRule["conditions"]>(
  [],
  [{ field: "n", op: "lt", value: 5 }],
  [{ field: "n", op: "lt", value: 10 }],
  [{ field: "n", op: "gt", value: 3 }],
);
const scope = {
  agentKey: fc.constantFrom(null, "dev", "ops"),
  operationKey: fc.constantFrom("a.x", "a.y"),
  resource,
  conditions,
};
const fixed = { installationName: null, toolKey: "t", expiresAt: null };

const rule = fc
  .record({
    id: fc.constantFrom("p", "q", "s", "u"),
    effect: fc.constantFrom("allow", "deny"),
    ...scope,
  })
  .map((fields): PolicyRule => ({ ...fixed, name: fields.id, ...fields }));

/** What a gate waits for: which verdicts pass, what resets them, and who. */
const requires = fc.constantFrom<PolicyGate["requires"]>(
  [{ agent: "qa", verdicts: ["pass"], since: [] }],
  [{ agent: "qa", verdicts: ["pass", "fail"], since: [] }],
  [{ agent: "qa", verdicts: ["pass"], since: ["dev"] }],
  [
    { agent: "qa", verdicts: ["pass"], since: [] },
    { agent: "reviewer", verdicts: ["ship"], since: [] },
  ],
);

const gate = fc
  .record({
    effect: fc.constant("deny" as const),
    requires,
    ...scope,
  })
  .map((fields): PolicyGate => ({ ...fixed, id: "g", name: "g", ...fields }));

/** A small policy: up to four rules with distinct ids, and maybe a gate. */
const policy = fc
  .record({
    rules: fc.uniqueArray(rule, { selector: (item) => item.id, maxLength: 4 }),
    gate: fc.option(gate, { nil: null }),
  })
  .map(({ rules, gate }): PolicyDocument => ({
    version: 2,
    rules,
    gates: gate ? [gate] : [],
    budgets: [],
  }));

const calls = ["dev", "ops", "qa"].flatMap((agentId) =>
  ["a.x", "a.y"].flatMap((operationKey) =>
    ["r1", "r2", "r10", "s"].flatMap((resourceId) =>
      [1, 4, 7, 20].map((n) => ({
        agentId,
        installationId: "i",
        toolKey: "t",
        operationKey,
        resourceKind: "r",
        resourceId,
        params: { n },
      })),
    ),
  ),
);

/** How much a decision lets through. No rule is the default: blocked. */
const rank = { none: 0, deny: 0, allow: 1 } as const;

/** Runs the calls are made in: none, and checkers' verdicts in some order. */
const at = now.toISOString();
const histories: Step[][] = [
  [["qa", "fail"]],
  [["qa", "pass"]],
  [
    ["qa", "pass"],
    ["reviewer", "ship"],
  ],
  [["qa", "pass"], ["reviewer", "ship"], ["dev"]],
];
const runs = [
  null,
  ...histories.map((steps) => ({
    run: "r",
    step: null,
    events: stepEvents(steps, at),
  })),
];
/**
 * Every call decided in every run, once per distinct policy: shrinking
 * tries the same policies again and again, and each decision validates the
 * whole document anew.
 */
const decided = new Map<string, ReturnType<typeof decideAll>>();
function decide(document: PolicyDocument) {
  const key = JSON.stringify(document);
  let decisions = decided.get(key);
  if (!decisions) decided.set(key, (decisions = decideAll(document)));
  return decisions;
}

function decideAll(document: PolicyDocument) {
  return runs.flatMap((run) =>
    calls.map((descriptor) => {
      const result = simulate({ document, descriptor, now, run } as Parameters<
        typeof simulate
      >[0]);
      return {
        rank: rank[result.outcome],
        blocked:
          result.outcome === "deny" && result.reason !== "no_matching_rule",
      };
    }),
  );
}

/** What actually happened to the calls between two policies. */
function effect(before: PolicyDocument, after: PolicyDocument) {
  const [was, is] = [decide(before), decide(after)];
  return {
    wider: was.some((_, index) => is[index]!.rank > was[index]!.rank),
    narrower: was.some((_, index) => is[index]!.rank < was[index]!.rank),
    unblocked: was.some(
      (_, index) => was[index]!.blocked && is[index]!.rank === rank.allow,
    ),
  };
}

const says = (changes: PermissionChange[], impacts: string[]) =>
  changes.some((change) => impacts.includes(change.impact));

const cases = { numRuns: 400 };
// Bounded: each case decides at most 2 policies × 5 runs × 96 calls once,
// 384,000 simulations in all, about 10 s with coverage on a quiet machine.
// The limit leaves room for a loaded CI runner.
const timeout = 60_000;

describe("the permission diff agrees with the evaluator", () => {
  // One property, so each pair of policies is decided once for every claim.
  test(
    "what the review says agrees with every decision that changed",
    () => {
      fc.assert(
        fc.property(policy, policy, (before, after) => {
          const changed = effect(before, after);
          // Unblocking a call lets it through more, so it is wider too.
          if (!changed.wider && !changed.narrower) return;
          const changes = permissionChanges(before, after);
          if (changed.wider)
            expect(
              says(changes, ["granted", "loosened", "changed", "needs_review"]),
              "anything let through more is reported as more, or for review",
            ).toBe(true);
          if (changed.narrower)
            expect(
              says(changes, [
                "revoked",
                "tightened",
                "changed",
                "needs_review",
              ]),
              "anything let through less is reported as less, or for review",
            ).toBe(true);
          if (changed.unblocked)
            expect(
              changes.some((change) => change.warning),
              "a call a deny or a gate blocked, now allowed, is always flagged",
            ).toBe(true);
        }),
        cases,
      );
    },
    timeout,
  );

  test(
    "no change in any decision is never reported as a grant or a loss",
    () => {
      fc.assert(
        fc.property(policy, (document) => {
          expect(
            permissionChanges(document, structuredClone(document)),
          ).toEqual([]);
        }),
        cases,
      );
    },
    timeout,
  );
});
