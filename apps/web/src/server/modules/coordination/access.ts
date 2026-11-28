import "server-only";
import type { RuntimeContext } from "@/server/db/context";
import { admitRun } from "./admission";
import { heartbeat, type Beat } from "./heartbeat";

/**
 * The access check's part in coordination: the session's heartbeat, then
 * its run's admission under the policy's run limits. A refused caller (a
 * paused agent) is denied anyway, so it takes no run slot.
 */
export async function coordinateRun(
  context: RuntimeContext,
  beat: Beat,
  pinned: {
    digest: string | null;
    workspaceRevision: string | null;
    refused: boolean;
  },
) {
  await heartbeat(context, beat);
  return {
    run_limit: pinned.refused ? null : await admitRun(context, beat, pinned),
  };
}
