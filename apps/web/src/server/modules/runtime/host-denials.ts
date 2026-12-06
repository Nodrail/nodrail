import "server-only";
import type { DecisionCode } from "@/contracts/v1/activity";
import type { HostDenial } from "@/contracts/v1/runtime-decisions";
import { stopDetail } from "@/server/modules/stops/denials";

// A denial its host decided, as Activity and Insights read it: the code of
// what denied it, the words they show and, for a gate or budget, the hold
// that counts it among "Denied by a gate or budget". Kinds, ids, states and
// counts only: never the call's values, which never leave the machine.

type Recorded = {
  decisionCode: DecisionCode;
  /** What Activity says, and the row's reason when the host sent none. */
  detail: string;
  hold?: { kind: "gate" | "budget"; id: string; name: string };
  /**
   * Refused before the rules, where its code alone doesn't say so: such a
   * call never reached a gate (see BEFORE_THE_RULES).
   */
  beforeRules?: true;
};

/**
 * The decisions that refuse a call before any rule or gate reads it: a
 * paused agent, a stopped run, a full run limit, a held path lock; and,
 * marked `before_rules` in its payload, a used-up telemetry budget. A hook
 * records none of them in its run's ledger, so a gate never covered them.
 */
export const BEFORE_THE_RULES: readonly DecisionCode[] = [
  "denied_agent_paused",
  "denied_run_stopped",
  "denied_run_limit",
  "denied_path_lock",
];

const runs = (count: number) => `${count} ${count === 1 ? "run" : "runs"}`;

export function hostDenial(denial: HostDenial): Recorded {
  switch (denial.kind) {
    case "run_stopped":
      return {
        decisionCode: "denied_run_stopped",
        detail: stopDetail(denial),
      };
    case "run_limit":
      return {
        decisionCode: "denied_run_limit",
        detail: `Denied: run limit ${denial.id}, ${runs(denial.active)} of ${denial.max} active`,
      };
    case "path_lock":
      return {
        decisionCode: "denied_path_lock",
        detail: `Denied: path lock ${denial.id} is held by another active run`,
      };
    case "telemetry_budget":
      return {
        decisionCode: "denied_by_budget",
        detail: `Denied: telemetry budget ${denial.id} is used up`,
        hold: { kind: "budget", id: denial.id, name: denial.id },
        beforeRules: true,
      };
    case "budget":
      return {
        decisionCode: "denied_by_budget",
        detail: `Denied: budget ${denial.id} is used up`,
        hold: { kind: "budget", id: denial.id, name: denial.id },
      };
    case "gate":
      return {
        decisionCode: "denied_by_gate",
        detail: `Denied: gate ${denial.id} is not met`,
        hold: { kind: "gate", id: denial.id, name: denial.id },
      };
    case "guard":
      return {
        decisionCode: "denied_by_guard",
        detail: `Denied: loop guard ${denial.id}`,
      };
    case "no_rule":
      return {
        decisionCode: "denied_no_rule",
        detail: "Denied: no rule covers it",
      };
  }
}
