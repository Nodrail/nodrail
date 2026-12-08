// What a finished step proves to a gate requirement (C01), and why it falls
// short. A receipt is agent-reported: a valid one proves conformance, not
// truth, so its own `anchor: fresh` or `tests: passed` never stands in for
// what the runtime observed (`since`, `subject`).
// A requirement is only `where` conditions on the step's record (Cloud's SQL
// reads the same); `verdict:` is sugar for one on the verdict role's word.
import type { Requirement } from "./policies.ts";
import type { RunEvent } from "./runs.ts";
import type { CompiledCondition } from "./shapes/types.ts";
import { matchWhere } from "./shapes/validate.ts";

type Finished = Extract<RunEvent, { type: "step.finished" }>;

/**
 * What a query or a gate reads of a finished step: what the receipt's roles
 * hold, and a declared receipt's `value` (in Cloud only what it keeps).
 */
export type StepRecord = {
  agent: string;
  verdict: string | null;
  /** A fixed receipt's categories; a declared one's count. */
  findings: string[] | number | null;
  usage: { tokens?: number; usd?: number };
  state: "valid" | "invalid" | "missing" | null;
  /** The declared receipt's name. */
  contract: string | null;
  value: Record<string, unknown> | null;
  /** The digest of the agent's definition that ran the step, when recorded. */
  revision: string | null;
};

export const stepRecord = (event: Finished): StepRecord => ({
  agent: event.agent,
  verdict: event.verdict,
  findings: event.receipt ? event.receipt.findings : event.findings,
  usage: event.usage,
  state: event.receipt?.state ?? null,
  contract: event.receipt?.name ?? null,
  value: event.receipt?.value ?? null,
  revision: event.revision ?? null,
});

/** A requirement as conditions on the step's record: its verdicts, then its `where`. */
export const requirementWhere = ({
  verdicts,
  where = [],
}: Requirement): CompiledCondition[] => [
  ...(verdicts.length
    ? [{ path: ["verdict"], op: "in" as const, values: verdicts }]
    : []),
  ...where.map((condition) => ({
    ...condition,
    path: ["value", ...condition.path],
  })),
];

/**
 * The revision the work is at now, read only when a requirement needs it,
 * and, once read as unknown, why (with what to do).
 */
export type Subject = (() => string | null) & {
  problem?: () => string | null;
};

/** Why a requirement on the current revision can't be judged. */
export const unreadableRevision = (problem?: string | null) =>
  `the current revision can't be read${problem ? `: ${problem}` : ""}`;

/** Why a finished step doesn't meet the requirement, or null when it does. */
export function shortfall(
  event: Finished,
  requirement: Requirement,
  subject: Subject | null,
): string | null {
  return (
    receiptShortfall(event, requirement) ??
    valueShortfall(event, requirement) ??
    subjectShortfall(event, requirement, subject)
  );
}

/**
 * Whether the requirement accepts the step's receipt as it was written:
 * its contract and value, without the revision it must be current for.
 */
export const accepts = (event: Finished, requirement: Requirement) =>
  (receiptShortfall(event, requirement) ??
    valueShortfall(event, requirement)) === null;

/** With a contract: only a valid receipt, read with the pinned contract, counts. */
function receiptShortfall(event: Finished, requirement: Requirement) {
  // Nothing to accept by, as Cloud's SQL: no verdicts and no contract.
  if (!requirement.contract)
    return requirement.verdicts.length
      ? null
      : "it names neither a verdict nor a declared receipt";
  const { receipt } = event;
  if (!receipt || receipt.state === "missing")
    return `its last step ended without a ${requirement.agent} receipt`;
  if (receipt.state === "invalid") {
    const issues = receipt.issues.map((i) => `${i.path}: ${i.code}`);
    return `its last receipt was invalid (${issues.join(", ") || receipt.reason})`;
  }
  if (receipt.contract !== requirement.contract)
    return "its last receipt was validated against another revision of the contract";
  return null;
}

/** Why the record misses the first condition it misses, or null. */
function valueShortfall(event: Finished, requirement: Requirement) {
  const record = stepRecord(event);
  const missed = requirementWhere(requirement).find(
    (condition) => !matchWhere([condition], record),
  );
  if (!missed) return null;
  if (missed.path[0] === "value")
    return "its last receipt doesn't meet the where conditions";
  return record.verdict === null
    ? "its last step ended without a verdict"
    : `its last verdict was ${record.verdict}`;
}

/** Freshness the runtime observed: the revision then equals the revision now. */
function subjectShortfall(
  event: Finished,
  requirement: Requirement,
  subject: Subject | null,
) {
  if (requirement.subject !== "revision") return null;
  const now = subject?.() ?? null;
  if (!event.subject) return "the revision it reviewed is unknown";
  if (!now) return unreadableRevision(subject?.problem?.());
  return event.subject === now ? null : "the work changed after its receipt";
}

const shown = (value: unknown) =>
  typeof value === "string" ? value : String(value);

function describeCondition(condition: CompiledCondition) {
  const path = condition.path.join(".");
  if (condition.op === "eq") return `${path} is ${shown(condition.value)}`;
  if (condition.op === "in")
    return `${path} is one of ${condition.values.join(", ")}`;
  const ends = [
    condition.min === null ? null : `at least ${shown(condition.min)}`,
    condition.max === null ? null : `at most ${shown(condition.max)}`,
  ].filter(Boolean);
  return `${path} is ${ends.join(" and ")}`;
}

/** A requirement's `where` in words: "status is done and findings.major is at most 2". */
export const describeWhere = (where: CompiledCondition[]) =>
  where.map(describeCondition).join(" and ");

/** The requirement in words: only declared values, never an observed one. */
export function describeRequirement({
  agent,
  verdicts,
  since,
  where,
  subject,
}: Requirement) {
  const parts = [
    verdicts.length
      ? `${agent} with ${verdicts.join(" or ")}`
      : `a valid ${agent} receipt`,
  ];
  if (where?.length) parts.push(`where ${describeWhere(where)}`);
  if (since.length)
    parts.push(`after the last change or ${since.join(" or ")} work`);
  if (subject === "revision") parts.push("on the current revision");
  return parts.join(" ");
}

/** The latest finished step of the requirement's agent, if any. */
export function lastFinished(requirement: Requirement, events: RunEvent[]) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === "step.finished" && event.agent === requirement.agent)
      return event;
  }
  return null;
}
