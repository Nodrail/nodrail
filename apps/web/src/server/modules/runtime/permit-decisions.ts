import "server-only";
import type {
  ActionDescriptor,
  ActionStatus,
  PermitResponse,
} from "@nodrail/sdk/protocol";
import type { RuntimeContext } from "@/server/db/context";
import { recordRuntimeDecision } from "@/server/modules/audit";
import {
  holdOf,
  placeOf,
  type Place,
  type RunVerdict,
} from "@/server/modules/runs/history";
import type { runtimeCaller } from "./caller";
import { guardAudit, stopForGuard } from "./guard-decisions";
import { recordServerPause } from "./pause-decisions";
import { holdNoted } from "./records";
import type { StatusRow } from "./status";

// A permit that isn't given: why, as the client reads it, and what is
// recorded of it.

export function blocked(
  row: StatusRow,
  code: Exclude<ActionStatus["code"], "READY" | "PERMIT_ISSUED">,
  reason: string | null,
): PermitResponse {
  return { code, action_id: row.id, reason };
}

/** The call a row records, as it was submitted. */
export const descriptorOf = (row: StatusRow): ActionDescriptor => ({
  tool: row.tool_key,
  operation: row.operation_key,
  resource: { kind: row.resource_kind, id: row.resource_id },
  params: row.params_safe as ActionDescriptor["params"],
});

/** A paused agent's permit: denied, and recorded apart, as its submit is. */
export async function pausedPermit(
  caller: Awaited<ReturnType<typeof runtimeCaller>>,
  row: StatusRow,
) {
  const { context } = caller;
  const place = await placeOf(context, row.id, false);
  await recordServerPause(caller, {
    key: `pause-permit:${row.id}`,
    descriptor: descriptorOf(row),
    runKey: place?.key,
  });
  return blocked(
    row,
    "DENIED",
    row.access_status === "paused" ? "agent_paused" : caller.refusal,
  );
}

/**
 * A permit the rules deny now: recorded, as a loop guard's when one denied
 * it, and a guard with `then: stop_run` stops the run.
 */
export async function deniedPermit(
  context: RuntimeContext,
  row: StatusRow,
  {
    verdict,
    decision,
    place,
    guardKeys,
  }: {
    verdict: RunVerdict;
    place: Place | null;
    guardKeys: Record<string, string>;
    decision: Omit<
      Parameters<typeof recordRuntimeDecision>[1],
      "eventType" | "decisionCode"
    >;
  },
) {
  const guarded = guardAudit(verdict);
  const hold = holdOf(verdict);
  const held = await holdNoted(
    context,
    { id: row.id, hold },
    row.agent_key,
    place,
  );
  await recordRuntimeDecision(context, {
    ...decision,
    eventType: "authorization.decided",
    decisionCode: "denied_by_rule",
    payload: held,
    ...guarded,
  });
  await stopForGuard(context, verdict, place, guardKeys);
  return blocked(row, "DENIED", guarded ? "guard" : (hold?.kind ?? "rule"));
}
