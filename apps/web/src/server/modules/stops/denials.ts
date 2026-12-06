import "server-only";
import { randomUUID } from "node:crypto";
import { descriptorDigest, type ActionDescriptor } from "@nodrail/sdk/protocol";
import type { RunStoppedDto } from "@/contracts/v1/stops";
import { AppError, type RuntimeContext } from "@/server/db/context";
import { recordRuntimeDecision } from "@/server/modules/audit";
import { existingRun } from "@/server/modules/runtime/pause-decisions";
import { liveRevision } from "@/server/modules/runtime/policy-revision";
import { insertRequest } from "@/server/modules/runtime/records";
import { NOT_RECORDED } from "@/server/modules/runtime/unrecorded";

// A stopped run's calls that Cloud decides (a submit, a permit) are denied
// here, as the hook denies them on its host: recorded in the run, with the
// reason `run_stopped`, and left out of its history, so a loop guard doesn't
// count them once a person resumes it.

/** What Activity says of a call a stop denied: who stopped the run, never why. */
export const stopDetail = (stop: Pick<RunStoppedDto, "by" | "guard">) =>
  stop.by === "guard" && stop.guard
    ? `Denied: run stopped by guard ${stop.guard}`
    : "Denied: run stopped by a person";

/**
 * Records a call denied because its run is stopped: an action request in
 * that run, under `key`, and its `denied_run_stopped` decision. Null when
 * the key was taken already (a retry), so the caller replays that one.
 */
export async function recordStopDenial(
  context: RuntimeContext,
  input: {
    key: string;
    adapterVersion?: string;
    descriptor: ActionDescriptor;
    runKey: string;
    stop: RunStoppedDto;
  },
): Promise<string | null> {
  const live = await liveRevision(context);
  if (!live) throw new AppError("BUSY");
  const id = randomUUID();
  const inserted = await insertRequest(context, {
    id,
    key: input.key,
    adapterVersion: input.adapterVersion,
    descriptor: input.descriptor,
    digest: descriptorDigest(context.installationId, input.descriptor),
    policyVersionId: live.id,
    // Outside the run's history, as a paused agent's denials are.
    accessEpoch: 0,
    evaluation: "denied",
    place: await existingRun(context, input.runKey),
    hold: null,
  });
  if (!inserted) return null;
  await recordRuntimeDecision(context, {
    eventType: "authorization.decided",
    decisionCode: "denied_run_stopped",
    actionRequestId: id,
    agentId: context.agentId,
    environmentId: context.environmentId,
    policyVersionId: live.id,
    payload: { detail: stopDetail(input.stop), ...NOT_RECORDED },
  });
  return id;
}
