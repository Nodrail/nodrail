// What a job's session tells its run from the hook: a call a full run
// limit refused (`run.limited`), so `nodrail job run` ends the attempt
// refused, whatever the host's exit code.
import { existsSync } from "node:fs";
import { DENIAL_ID } from "./host-denial.ts";
import { jobSession } from "./job-brief.ts";
import { record, runFile, withRunLock } from "./ledger.ts";
import type { LocalHookOptions } from "./local-hook.ts";
import type { Environment } from "./run-key.ts";

/**
 * A job's call refused for a full run limit, told in the job's run (one
 * `nodrail job run` started it, so the run's file is there). Best effort:
 * the call is refused either way.
 */
export function limitedJob(
  place: { directory: string; run: string | null; env: Environment },
  options: Pick<LocalHookOptions, "accessDenial" | "now">,
) {
  const denial = options.accessDenial;
  if (denial?.kind !== "run_limit" || !DENIAL_ID.test(denial.id)) return;
  if (!place.run || jobSession(place.env) === null) return;
  const { directory, run } = place;
  try {
    if (!existsSync(runFile(directory, run))) return;
    withRunLock(directory, run, () =>
      record(directory, run, {
        type: "run.limited",
        at: options.now.toISOString(),
        limit: denial.id,
      }),
    );
  } catch {
    // Unrecorded, the attempt ends as its host does; the call was refused.
  }
}
