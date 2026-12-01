// What a call records of its run's issue key, in the run's lock: before it
// is judged, the issue NODRAIL_ISSUE or the branch names; after, the one a
// dispatch's declared brief gives, when the dispatch goes ahead.
import { issueKeyOf, type Issue } from "./issue-key.ts";
import { record } from "./ledger.ts";
import type { Judged, LocalHookOptions } from "./local-hook.ts";
import { ignoredIssue, pinIssue, pinnedIssue } from "./run-issue.ts";
import { badIssue, issueKey, namedIssue, type Environment } from "./run-key.ts";
import type { RunEvent } from "./runs.ts";

export type IssuePlace = {
  directory: string;
  run: string;
  cwd: string;
  env: Environment;
};

/** The run's events with what was recorded, and what the hook says of it. */
type Recorded = { events: RunEvent[]; notes: string };

function pinned(
  place: IssuePlace,
  events: RunEvent[],
  named: Issue | null,
  at: string,
): Recorded {
  const entry = pinIssue(events, named, at);
  if (!entry) return { events, notes: "" };
  const was = pinnedIssue(events);
  record(place.directory, place.run, entry);
  return {
    events: [...events, entry],
    notes: entry.ignored && was ? ignoredIssue(entry, was) : "",
  };
}

/**
 * Before a call is judged: NODRAIL_ISSUE, or, while the run has none, the
 * branch's. The branch is read only then: once pinned, the run's issue is
 * in its ledger. Throws when it can't be recorded.
 */
export function issueBeforeCall(
  place: IssuePlace,
  events: RunEvent[],
  options: Pick<LocalHookOptions, "issuePattern" | "now">,
): Recorded {
  const named = namedIssue(place.env);
  const warning =
    named && "invalid" in named ? `${badIssue("NODRAIL_ISSUE")}\n` : "";
  if (!(named && "issue" in named) && pinnedIssue(events))
    return { events, notes: warning };
  const issue = issueKey(place.cwd, place.env, {
    pattern: options.issuePattern,
  });
  const done = pinned(place, events, issue, options.now.toISOString());
  return { ...done, notes: warning + done.notes };
}

/**
 * After a dispatch that goes ahead: the issue its declared brief gives,
 * pinned while the run has none declared; a different one, once one is,
 * recorded as ignored and said. Throws when it can't be recorded.
 */
export function issueOfDispatch(
  place: IssuePlace,
  events: RunEvent[],
  judged: Pick<Judged, "briefIssue">,
  options: Pick<LocalHookOptions, "now">,
): Recorded {
  if (judged.briefIssue === undefined) return { events, notes: "" };
  const issue = issueKeyOf(judged.briefIssue);
  if (!issue) return { events, notes: `${badIssue("the brief's issue")}\n` };
  return pinned(
    place,
    events,
    { issue, source: "brief" },
    options.now.toISOString(),
  );
}

/** The run's issue key as its events pin it, or null. */
export const issueOf = (events: readonly RunEvent[]) =>
  pinnedIssue(events)?.issue ?? null;
