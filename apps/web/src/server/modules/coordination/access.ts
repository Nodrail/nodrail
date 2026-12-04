import "server-only";
import { AppError, type RuntimeContext } from "@/server/db/context";
import { admitRun, limitsRuns } from "./admission";
import { heartbeat, type Beat } from "./heartbeat";

/**
 * The access check's part in coordination: its run's admission under the
 * policy's run limits (per issue, its session's), then the session's
 * heartbeat. Only a run let in is
 * recorded as active: a refused run (a full run limit, or a paused agent,
 * which is denied anyway and so takes no slot) does no work, so it is
 * neither listed nor counted in overlaps, and a SessionEnd always counts.
 * A check that names no run, while the policy limits runs, is refused:
 * an unnamed run can't be counted.
 */
export async function coordinateRun(
  context: RuntimeContext,
  beat: Beat | null,
  pinned: {
    digest: string | null;
    workspaceRevision: string | null;
    refused: boolean;
  },
) {
  if (!beat) {
    if (!pinned.refused && (await limitsRuns(context, pinned)))
      throw new AppError(
        "INVALID_INPUT",
        "This policy limits active runs, so the access check must name its run and session. Update the Nodrail hook.",
      );
    return {};
  }
  const admitted = pinned.refused
    ? { refused: null, warned: null }
    : await admitRun(context, beat, pinned);
  const run_limit = admitted.refused;
  if (beat.event === "SessionEnd" || (!pinned.refused && !run_limit))
    await heartbeat(context, beat);
  // A full limit that only warns: the run goes ahead, and is told so.
  return {
    run_limit,
    ...(admitted.warned ? { run_limit_warning: admitted.warned } : {}),
  };
}
