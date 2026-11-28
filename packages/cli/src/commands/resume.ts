import { resumeInLedger } from "@nodrail/sdk/ledger";
import type { Command } from "../context.ts";
import { localRun } from "./stop.ts";

/**
 * `nodrail resume [run]`: resumes a local run a person or a loop guard
 * stopped, so its calls are decided by the rules again.
 */
export async function resume(command: Command) {
  const { directory, run } = localRun(command, "resume");
  const change = resumeInLedger(directory, run, new Date());
  command.print({ run, changed: change.changed, stopped: null }, () =>
    change.changed
      ? `Resumed run ${run}: the rules decide its calls again.`
      : `Run ${run} isn't stopped.`,
  );
}
