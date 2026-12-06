// What the released-sugar conformance tests decide on: sample steps,
// receipts and runs for a compiled policy document, the same in the SDK's
// test (rule files, contracts) and the CLI's (nodrail.yaml projects).
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import type {
  PolicyBudget,
  PolicyDocument,
  Requirement,
} from "../../src/policies";
import { parseReceipt } from "../../src/receipts";
import { readFixedReceipt } from "../../src/client/fixed-receipt";
import { shortfall } from "../../src/run-receipts";
import { finishedEvent } from "../../src/run-steps";
import {
  budgetState,
  explainBudget,
  explainGate,
  unmetRequirements,
  type RunEvent,
} from "../../src/runs";
import type { CompiledCondition } from "../../src/shapes/types";

export const sha = (value: unknown) =>
  createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex")
    .slice(0, 16);

export const filesUnder = (
  root: string,
  dir: string,
  test: RegExp,
): string[] => {
  const at = join(root, dir);
  if (!existsSync(at)) return [];
  // Pin keys are posix paths from the repository root, on every platform.
  return readdirSync(at, { recursive: true, encoding: "utf8" })
    .map((file) => file.split(sep).join("/"))
    .filter((file) => test.test(file))
    .sort()
    .map((file) => `${dir}/${file}`);
};

/** Every digest a compiled value holds, by where it is. */
export const digests = (
  value: unknown,
  found: string[] = [],
  at = "",
): string[] => {
  if (typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value))
    found.push(`${at}=${value.slice(7, 23)}`);
  else if (Array.isArray(value))
    value.forEach((item, index) => digests(item, found, `${at}[${index}]`));
  else if (value && typeof value === "object")
    for (const [key, item] of Object.entries(value))
      digests(item, found, `${at}.${key}`);
  return found;
};

/** The fenced code blocks of a page, by language and position. */
export const codeBlocks = (text: string) =>
  [...text.matchAll(/^```([^\n]*)\n([\s\S]*?)^```$/gm)].map(
    ([, info = "", body = ""], index) => ({ info, body, index }),
  );

const STEP = { id: "s1", agent: "main" };
const at = (second: number) =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

/** Values that meet a condition and values that miss it, at its path. */
function valuesFor(condition: CompiledCondition): unknown[] {
  if (condition.op === "eq") return [condition.value, "zz-other", 999_999];
  if (condition.op === "in")
    return [...(condition.values as unknown[]), "zz-other"];
  const ends = [condition.min, condition.max].filter((end) => end !== null);
  return ends.flatMap((end): unknown[] =>
    typeof end === "number" ? [end - 1, end, end + 1] : [end],
  );
}

const setPath = (value: Record<string, any>, path: string[], item: unknown) => {
  let at = value;
  for (const key of path.slice(0, -1)) at = at[key] ??= {};
  at[path.at(-1)!] = item;
  return value;
};

/** Finished steps a requirement may see: fixed, declared, valid or not. */
function finishedSamples(
  document: PolicyDocument,
  agent: string,
  words: string[],
) {
  const contract =
    "receipts" in document ? document.receipts[agent] : undefined;
  const base = { type: "step.finished" as const, step: "s2", agent, at: at(3) };
  const fixed = [...words, "zz-other", null].map((verdict) => ({
    ...base,
    verdict,
    findings: [],
    usage: {},
  }));
  if (!contract) return fixed;
  // The property the verdict role is on: the value says the same word.
  const said =
    Object.entries(contract.shape.properties).find(
      ([, property]) => property.role === "verdict",
    )?.[0] ?? "verdict";
  const record = (
    state: "valid" | "invalid" | "missing",
    value: object | null,
    digest = contract.contract,
  ) => ({
    name: contract.name,
    contract: digest,
    state,
    via: "stop" as const,
    value: value as Record<string, unknown> | null,
    findings: state === "valid" ? 0 : null,
    issues: state === "valid" ? [] : [{ path: "(value)", code: "not-final" }],
    reason: state === "valid" ? null : "sample",
  });
  const where =
    "gates" in document
      ? document.gates.flatMap((gate) =>
          gate.requires
            .filter((need) => need.agent === agent)
            .flatMap((need: Requirement) => need.where ?? []),
        )
      : [];
  const values: Record<string, unknown>[] = [{}];
  for (const condition of where)
    for (const item of valuesFor(condition))
      values.push(setPath({}, condition.path, item));
  const meeting: Record<string, any> = {};
  for (const condition of where)
    setPath(
      meeting,
      condition.path,
      valuesFor(condition)[
        condition.op === "range" &&
        condition.min !== null &&
        typeof condition.min === "number"
          ? 1
          : 0
      ],
    );
  values.push(meeting);
  const declared = [...words, "zz-other"].flatMap((verdict) =>
    values.map((value) => ({
      ...base,
      verdict,
      findings: [],
      usage: {},
      receipt: record("valid", { ...value, [said]: verdict }),
    })),
  );
  return [
    ...fixed,
    ...declared,
    {
      ...base,
      verdict: null,
      findings: [],
      usage: {},
      receipt: record("invalid", null),
    },
    {
      ...base,
      verdict: null,
      findings: [],
      usage: {},
      receipt: record("missing", null),
    },
    {
      ...base,
      verdict: words[0] ?? null,
      findings: [],
      usage: {},
      receipt: record(
        "valid",
        { [said]: words[0] },
        `sha256:${"0".repeat(64)}`,
      ),
    },
    {
      ...base,
      verdict: words[0] ?? null,
      findings: [],
      usage: {},
      receipt: record("valid", { ...meeting, [said]: words[0] }),
      subject: "rev-a",
    },
    {
      ...base,
      verdict: words[0] ?? null,
      findings: [],
      usage: {},
      receipt: record("valid", { ...meeting, [said]: words[0] }),
      subject: "rev-b",
    },
  ];
}

/** What each gate and budget decides over sample runs. */
export function decisions(document: PolicyDocument) {
  const said: string[] = [];
  const subject = Object.assign(() => "rev-a", { problem: () => null });
  const gates = "gates" in document ? document.gates : [];
  for (const gate of gates)
    for (const need of gate.requires) {
      const words = [
        ...new Set(
          gates.flatMap((each) =>
            each.requires
              .filter((r) => r.agent === need.agent)
              .flatMap((r) => r.verdicts),
          ),
        ),
      ];
      for (const finished of finishedSamples(document, need.agent, words)) {
        const events = [
          { type: "step.started", step: "s2", agent: need.agent, at: at(2) },
          finished,
        ] as RunEvent[];
        const run = { run: "r", step: STEP, events };
        const unmet = unmetRequirements(gate, run, subject);
        said.push(
          [
            gate.id,
            need.agent,
            shortfall(finished as never, need, subject) ?? "met",
            unmet.length ? explainGate(gate, unmet, run, subject) : "open",
          ].join(" | "),
        );
      }
    }
  for (const budget of ("budgets" in document
    ? document.budgets
    : []) as (PolicyBudget & { measure?: unknown })[]) {
    if (budget.measure !== undefined) continue;
    const agent = budget.agent ?? "main";
    for (const used of [0, budget.limit - 1, budget.limit, budget.limit + 1]) {
      const events: RunEvent[] = [
        { type: "step.started", step: "s1", agent, at: at(1) },
        ...Array.from(
          { length: Math.max(0, Math.min(used, 200)) },
          (_, index) => ({
            type: "action" as const,
            step: "s1",
            agent,
            at: at(2),
            tool: "t",
            operation: `o${index}`,
            outcome: "allow" as const,
          }),
        ),
        {
          type: "step.finished",
          step: "s0",
          agent,
          at: at(3),
          verdict: null,
          findings: [],
          usage: {
            tokens: Math.max(0, Math.round(used)),
            usd: Math.max(0, used),
          },
        },
      ];
      for (const caller of [agent, "other"]) {
        const state = budgetState(
          budget,
          { run: "r", step: { id: "s1", agent: caller }, events },
          caller,
        );
        said.push(
          `${budget.id} ${used} ${caller}: ${state ? `${state.state} ${explainBudget(state)}` : "none"}`,
        );
      }
      const none = budgetState(budget, null, agent);
      said.push(`${budget.id} no run: ${none ? explainBudget(none) : "none"}`);
    }
  }
  return said;
}

/** The fixed receipt, read every way it is read, on sample messages. */
export function receiptDecisions() {
  const bodies = [
    "verdict: pass",
    "verdict: Ship It\nfindings: [Correctness, scope drift]",
    "verdict: PASS\nfindings:\n  - a\n  - b\ntokens: 12\nusd: 0.4",
    "verdict: 12",
    "verdict: '12'",
    "verdict: true",
    "verdict: pass\nverdict: fail",
    "verdict: pass\nnote: anything else",
    "agent: reviewer\nverdict: fix-first",
    "findings: [1, two, 'three']",
    "tokens: -1\nverdict: pass",
    "usd: 1e3",
    `verdict: ${"x".repeat(40)}`,
    "verdict: [a, b]",
    "{verdict: pass}",
    "verdict: pass\nfindings: []",
    "",
  ];
  const messages = [
    "no receipt at all",
    ...bodies.map((body) => `Done.\n\n\`\`\`nodrail-receipt\n${body}\n\`\`\``),
    "```nodrail-receipt\nverdict: pass\n```\nmore text after",
    `\`\`\`nodrail-receipt\nverdict: pass\nnote: ${"y".repeat(9000)}\n\`\`\``,
  ];
  const document = { version: 1, rules: [] } as unknown as PolicyDocument;
  return messages.map((message) =>
    JSON.stringify([
      parseReceipt(message),
      readFixedReceipt(message),
      finishedEvent({
        document,
        step: { id: "s", agent: "qa" },
        message,
        via: "stop",
        at: at(0),
        cwd: process.cwd(),
      }),
    ]),
  );
}
