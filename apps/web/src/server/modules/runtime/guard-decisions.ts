import "server-only";
import { guardFinding } from "@nodrail/sdk";
import type { RuntimeContext } from "@/server/db/context";
import { recordRuntimeDecision } from "@/server/modules/audit";
import type { Place, RunVerdict } from "@/server/modules/runs/history";
import { stopByGuard } from "@/server/modules/stops";
import type { noteHold } from "./records";

// A loop guard Cloud judged (a submit or a permit in a run): its denial is
// recorded as the guard's, with what it found, and a guard with
// `then: stop_run` stops the run, as the hook does on its host.

/** The guard that denied the call, or null when something else decided. */
export function deniedByGuard(verdict: RunVerdict) {
  if (verdict.reason !== "guard" || verdict.outcome !== "deny") return null;
  return verdict.guards?.find(({ id }) => id === verdict.matchedRuleId) ?? null;
}

/** The audit code and payload of a denial: the guard's words, never the call's values. */
export function guardAudit(verdict: RunVerdict) {
  return deniedByGuard(verdict)
    ? {
        decisionCode: "denied_by_guard" as const,
        payload: { detail: verdict.explanation },
      }
    : null;
}

/** Stops the run when the guard that denied the call says `then: stop_run`. */
export async function stopForGuard(
  context: RuntimeContext,
  verdict: RunVerdict,
  place: Place | null,
  guardKeys: Record<string, string>,
) {
  const guard = deniedByGuard(verdict);
  if (!guard?.stopsRun || !place) return;
  const key = guardKeys[guard.id] ?? guard.id;
  await stopByGuard(context, place.runId, {
    guard: key,
    reason: guardFinding({ ...guard, id: key }),
  });
}

/**
 * A submit the rules deny: by a rule, by a loop guard, or because no rule
 * covers it, said so, so a person can add one.
 */
export async function recordSubmitDenial(
  context: RuntimeContext,
  input: {
    id: string;
    policyVersionId: string;
    verdict: RunVerdict;
    held: ReturnType<typeof noteHold>;
  },
) {
  const { verdict } = input;
  await recordRuntimeDecision(context, {
    eventType: "authorization.decided",
    decisionCode:
      verdict.outcome === "none" ? "denied_no_rule" : "denied_by_rule",
    actionRequestId: input.id,
    agentId: context.agentId,
    environmentId: context.environmentId,
    policyVersionId: input.policyVersionId,
    matchedLogicalRuleId: verdict.matchedRuleId ?? undefined,
    payload: input.held,
    ...guardAudit(verdict),
  });
}
