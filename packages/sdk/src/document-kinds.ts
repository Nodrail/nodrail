// Which kind of policy document is which, for code that reads any version.
import type { EvidenceNeed, NumericBudget } from "./accountable-document.ts";
import type { LoopGuard } from "./loop-guard.ts";
import type { PathLock, RunLimit } from "./coordination-rules.ts";
import type { PolicyDocument, PolicyGate } from "./policies.ts";
import {
  isTelemetryBudget,
  type AnyLimit,
  type TelemetryBudget,
} from "./telemetry-budget.ts";

/** A document that carries declared contracts: version 3 and later. */
export type ContractsDocument = Extract<PolicyDocument, { version: 3 | 4 | 5 }>;
export const hasContracts = (
  document: PolicyDocument,
): document is ContractsDocument => document.version >= 3;
/**
 * A document with evidence and numeric budgets: version 4, and version 5,
 * which is version 4 plus its own arrays.
 */
export type AccountableDocument = Extract<PolicyDocument, { version: 4 | 5 }>;
export const isAccountable = (
  document: PolicyDocument,
): document is AccountableDocument => document.version >= 4;
/**
 * The numeric budgets of a document, which a run ledger or the shared
 * authority counts; only version 4 and later have any. Telemetry budgets
 * are apart: see telemetryBudgetsOf.
 */
export const limitsOf = (document: PolicyDocument): NumericBudget[] =>
  isAccountable(document)
    ? (document.limits as AnyLimit[]).filter(
        (limit): limit is NumericBudget => !isTelemetryBudget(limit),
      )
    : [];
/** The telemetry budgets of a document; only version 5 has any. */
export const telemetryBudgetsOf = (
  document: PolicyDocument,
): TelemetryBudget[] =>
  document.version === 5 ? document.limits.filter(isTelemetryBudget) : [];
/** The loop guards of a document; only version 5 has any. */
export const guardsOf = (document: PolicyDocument): LoopGuard[] =>
  document.version === 5 ? document.guards : [];
/** The run limits of a document; only version 5 has any. */
export const runLimitsOf = (document: PolicyDocument): RunLimit[] =>
  document.version === 5 ? document.run_limits : [];
/** The path locks of a document; only version 5 has any. */
export const pathLocksOf = (document: PolicyDocument): PathLock[] =>
  document.version === 5 ? document.path_locks : [];
/** A gate's evidence requirements; only version 4 has any. */
export const evidenceOf = (gate: PolicyGate): EvidenceNeed[] =>
  "evidence" in gate && gate.evidence ? gate.evidence : [];

/** What the compiler adds to a command gate's id for `<prefix> <args…>`. */
const WITH_ARGUMENTS = "-args";

/**
 * The id a person declared for a gate. A gate on a command prefix compiles
 * to two: the command alone, under the declared id, and the command with
 * arguments, under `<id>-args`, which is the compiler's, never the person's.
 */
export function declaredGateId(gate: PolicyGate) {
  const { resource, toolKey, id, name } = gate;
  return toolKey === "shell" &&
    resource.kind === "command" &&
    resource.match === "prefix" &&
    id.endsWith(WITH_ARGUMENTS) &&
    name.endsWith(" with arguments")
    ? id.slice(0, -WITH_ARGUMENTS.length)
    : id;
}

/** Each gate once, as declared: a command gate's `-args` twin is left out. */
export function declaredGates<T extends PolicyGate>(gates: readonly T[]) {
  const seen = new Set<string>();
  return gates.filter((gate) => {
    const id = declaredGateId(gate);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}
