// The runs a gate's saved queries read (engine level 10), for one hook
// call: only the run files written inside the widest window any of them
// asks for, read once, strictly. Node only.
import { nonEmptyText } from "./actions.ts";
import { ledgerDirectory, readRunsSince, type Environment } from "./ledger.ts";
import { parseEvent } from "./local-hook.ts";
import { isAccountable, type PolicyDocument } from "./policies.ts";
import { readsQueries, type HistoryReader } from "./query-requirement.ts";
import { queryRuns } from "./step-reducer.ts";
import { sinceMs } from "./step-query.ts";

/**
 * The reader for one decision, or null when no gate reads a query. The
 * ledger is read on the first answer, so a call no such gate covers never
 * reads it; a file that can't be read makes every answer throw.
 */
export function historyReader(
  document: PolicyDocument,
  ledger: string | null,
): HistoryReader | null {
  if (!readsQueries(document) || !isAccountable(document)) return null;
  const widest = Math.max(
    ...document.gates.flatMap((gate) =>
      (gate.queries ?? []).map((need) => sinceMs(need.read.since)),
    ),
  );
  let runs: ReturnType<typeof readRunsSince> | Error | null = null;
  return {
    answer(query, now) {
      if (!ledger) throw new Error("this folder has no run ledger");
      if (runs === null)
        try {
          runs = readRunsSince(ledger, now.getTime() - widest);
        } catch (error) {
          runs = error as Error;
        }
      if (runs instanceof Error) throw runs;
      return queryRuns(runs, query, { now });
    },
  };
}

/** The reader for a hook event, from the ledger of the folder it ran in. */
export function hookHistory(
  stdin: string,
  document: PolicyDocument,
  env: Environment,
): HistoryReader | null {
  if (!readsQueries(document)) return null;
  const cwd = nonEmptyText(parseEvent(stdin)?.cwd) ?? process.cwd();
  let ledger: string | null;
  try {
    ledger = ledgerDirectory(cwd, env);
  } catch {
    ledger = null;
  }
  return historyReader(document, ledger);
}
