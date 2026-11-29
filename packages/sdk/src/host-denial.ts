// What denied a call the hook decided on its host, as the control plane
// records it: the kind of thing that held it and its id, with counts and
// states only. Never the call's values, so it is reported even when the
// project doesn't send call arguments, and Activity can say which run
// limit, path lock, budget or stop it was.
import type { SimulationResult } from "./simulator.ts";

export type HostDenial =
  | {
      /** The run is stopped: by a person, or by a loop guard. */
      kind: "run_stopped";
      by: "person" | "guard";
      guard?: string;
    }
  | { kind: "run_limit"; id: string; active: number; max: number }
  | { kind: "path_lock"; id: string }
  | { kind: "telemetry_budget"; id: string }
  | { kind: "guard" | "gate" | "budget"; id: string }
  | { kind: "no_rule" };

/** The ids a denial names: a policy's rule, guard, gate, budget or lock ids. */
export const DENIAL_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const ID = DENIAL_ID;

/** A stop's denial: who stopped the run, and which guard, never why. */
export const stopDenial = (stop: {
  by: "person" | "guard";
  guard?: string | undefined;
}): HostDenial => ({
  kind: "run_stopped",
  by: stop.by,
  ...(stop.by === "guard" && stop.guard && ID.test(stop.guard)
    ? { guard: stop.guard }
    : {}),
});

/** What the rules' denial was, when it wasn't a plain rule's. */
export function decisionDenial(
  decision: SimulationResult | null,
): HostDenial | null {
  if (!decision || (decision.outcome !== "deny" && decision.outcome !== "none"))
    return null;
  if (decision.reason === "no_matching_rule") return { kind: "no_rule" };
  const id = decision.matchedRuleId;
  if (!id || !ID.test(id)) return null;
  switch (decision.reason) {
    case "guard":
    case "gate":
    case "budget":
      return { kind: decision.reason, id };
    default:
      return null;
  }
}

/** The id a denial names, as the decision's rule. */
export const denialRule = (denial: HostDenial) =>
  "id" in denial
    ? denial.id
    : denial.kind === "run_stopped"
      ? denial.guard
      : undefined;
