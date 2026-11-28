import "server-only";
import type { ActionDescriptor, ActionStatus } from "@nodrail/sdk/protocol";
import { AppError, type RuntimeContext } from "@/server/db/context";
import type { Place } from "@/server/modules/runs/history";
import { recordStopDenial, runStop } from "@/server/modules/stops";
import { findByKey, loadAction, toStatus, type StatusRow } from "./status";

// A stopped run denies every call Cloud decides before the rules, as the
// hook does on its host, until a person resumes it: a submit in the run, and
// a permit for a call submitted before the stop.

/**
 * A submit in a stopped run: recorded as denied under its key, with the
 * reason `run_stopped`. Null when the run isn't stopped. A retry of a key
 * already taken goes to `again` (the replay).
 */
export async function stoppedSubmission(
  context: RuntimeContext,
  input: {
    key: string;
    adapterVersion?: string;
    descriptor: ActionDescriptor;
    runKey?: string;
  },
  again: (row: StatusRow) => Promise<ActionStatus>,
): Promise<ActionStatus | null> {
  const stop = input.runKey ? await runStop(context, input.runKey) : null;
  if (!input.runKey || !stop) return null;
  const denied = await recordStopDenial(context, {
    ...input,
    runKey: input.runKey,
    stop,
  });
  const row = denied
    ? await loadAction(context, denied)
    : await findByKey(context, input.key);
  if (!row) throw new AppError("BUSY");
  return denied ? toStatus(row, context) : again(row);
}

/**
 * Whether a permit is denied because its call's run was stopped since the
 * submit. The denial is recorded apart, so the call can still be permitted
 * once a person resumes the run.
 */
export async function stoppedPermit(
  context: RuntimeContext,
  row: Pick<StatusRow, "id">,
  place: Place | null,
  descriptor: ActionDescriptor,
) {
  const stop = place ? await runStop(context, place.key) : null;
  if (!place || !stop) return false;
  await recordStopDenial(context, {
    key: `stop-permit:${row.id}`,
    descriptor,
    runKey: place.key,
    stop,
  });
  return true;
}
