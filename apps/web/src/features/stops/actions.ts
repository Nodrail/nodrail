"use server";

import { type ActionResult } from "@/components/app/action-result";
import { runWorkspaceAction } from "@/features/shell/load-view";
import { resumeRun, stopRun } from "@/server/modules/stops";
import { deliverSoon } from "@/server/notifications/deliver-soon";

/** The run a console action is about. */
type RunTarget = { workspace: string; environment: string; runId: string };

/** Stops a run from the console: its calls are denied until it is resumed. */
export async function stopRunAction(
  { workspace, environment, runId }: RunTarget,
  _previous: ActionResult,
  formData: FormData,
): Promise<ActionResult> {
  const reason = formData.get("reason");
  const result = await runWorkspaceAction(
    workspace,
    (context) =>
      stopRun(context, environment, runId, {
        reason: typeof reason === "string" ? reason : "",
      }),
    {
      INVALID_INPUT: "Say why, in up to 500 characters.",
      FORBIDDEN: "Stopping a run needs agent management.",
    },
  );
  if (result.status === "ok") deliverSoon();
  return result.status === "ok"
    ? { status: "ok", message: "Run stopped." }
    : result;
}

export async function resumeRunAction({
  workspace,
  environment,
  runId,
}: RunTarget): Promise<ActionResult> {
  const result = await runWorkspaceAction(
    workspace,
    (context) => resumeRun(context, environment, runId, {}),
    { FORBIDDEN: "Resuming a run needs agent management." },
  );
  return result.status === "ok"
    ? { status: "ok", message: "Run resumed." }
    : result;
}
