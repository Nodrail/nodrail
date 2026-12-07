import "server-only";
import type { DecisionCode } from "@/contracts/v1/activity";
import type { HostDecisionInput } from "@/contracts/v1/runtime-decisions";

// A call refused before it was recorded: a hook keeps no such call in its
// run's ledger, so a read that counts what gates covered (gate_fail_rate)
// leaves it out, locally and in Cloud alike.
// The decision's event says so with one mark in its payload.

/** The mark a decision's payload carries when its call was never recorded. */
export const NOT_RECORDED = { recorded: false } as const;

/**
 * The codes of decisions that never record their call, for events written
 * before the mark: a paused agent, a stopped run, a full run limit and a
 * held path lock. A used-up telemetry budget shares its code with a rule's
 * budget, so only the mark tells it.
 */
export const UNRECORDED_CODES: readonly DecisionCode[] = [
  "denied_agent_paused",
  "denied_run_stopped",
  "denied_run_limit",
  "denied_path_lock",
];

/** The refusals a hook never records, as it names them to an older server. */
const UNRECORDED_DENIALS: ReadonlySet<string> = new Set([
  "run_stopped",
  "run_limit",
  "path_lock",
  "telemetry_budget",
]);

/**
 * Whether a host's decision was never recorded: the hook says so, or, from
 * a hook that doesn't, a paused agent or a refusal its kind says comes
 * before the record. Read whether the report is live or late.
 */
export const hostUnrecorded = (
  input: Pick<HostDecisionInput, "recorded" | "paused_agents" | "denial">,
) =>
  input.recorded === false ||
  !!input.paused_agents ||
  (input.denial !== undefined && UNRECORDED_DENIALS.has(input.denial.kind));
