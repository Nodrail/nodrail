// Whether a job's session may start: the run limits on its keys this
// machine counts, read as its first call's admission will count them, from
// the same lease store, with the same count (`fullFor`) and the same
// refusal. Read only: the hook still decides every call, so two starts at
// once are still held to the limit.
import { countedLocally, limitCount, limitPer } from "./coordination-rules.ts";
import { fullAnswer, stoppedIn } from "./hook-run-limit.ts";
import type { KeyValues } from "./keys.ts";
import { fullFor, releaseLeases } from "./lease-store.ts";
import { ledgerDirectory, readRun } from "./ledger.ts";
import { sameAttempt } from "./run-lifecycle.ts";
import { runLimitsOf, type PolicyDocument } from "./policies.ts";
import { nodrailDirectory, type Environment } from "./run-key.ts";

type Place = { cwd: string; env: Environment; now: Date };

/**
 * Why a session about to start on `run`, with these key values, would be
 * refused by a run limit this machine counts, as its first call would be
 * told; null when none is full.
 */
export function startRefusal(
  document: PolicyDocument,
  start: { run: string; keys: KeyValues },
  place: Place,
): string | null {
  const claims = runLimitsOf(document).flatMap((of) => {
    const key = limitPer(of)?.key;
    const value = key === undefined ? undefined : start.keys[key];
    const count = limitCount(of);
    if (
      value === undefined ||
      of.mode === "warn" ||
      !countedLocally(of) ||
      count === "dispatches"
    )
      return [];
    return [{ of, limit: { id: of.id, max: of.max, count }, value }];
  });
  if (!claims.length) return null;
  const full = fullFor(nodrailDirectory(place.cwd, place.env), {
    run: start.run,
    now: place.now,
    claims,
    stopped: stoppedIn(ledgerDirectory(place.cwd, place.env)),
  });
  for (const each of full) {
    const claim = claims.find((one) => one.limit.id === each.limit.id)!;
    const refusal = fullAnswer(each, claim.value, place.now, claim.of).refusal;
    if (refusal) return refusal;
  }
  return null;
}

/**
 * Gives back what the sessions of one ended attempt hold: those the hook
 * recorded as joining it (`run.session`). A dead attempt's session would
 * otherwise hold its place until its lease runs out, and the retry be
 * refused on its own account. How many.
 */
export function releaseAttempt(
  run: string,
  of: { invocation: string; attempt: number },
  place: Place,
) {
  const directory = nodrailDirectory(place.cwd, place.env);
  const sessions = new Set(
    readRun(ledgerDirectory(place.cwd, place.env), run).flatMap((event) =>
      event.type === "run.session" && sameAttempt(event, of)
        ? [event.session]
        : [],
    ),
  );
  let released = 0;
  for (const session of sessions)
    released += releaseLeases(directory, { session });
  return released;
}
