// What a call records of its run's issue key, in the run's lock: before it
// is judged, the issue NODRAIL_ISSUE or the branch names; after, the one a
// dispatch's declared brief gives, when the dispatch goes ahead. And what
// of it leaves the machine: a declared key, or one the project's own
// pattern read; a key the default pattern read stays here.
import { closeSync, existsSync, openSync } from "node:fs";
import { issueKeyOf, type Issue } from "./issue-key.ts";
import { readRun, record, runFile } from "./ledger.ts";
import type { Judged, LocalHookOptions } from "./local-hook.ts";
import { ignoredIssue, pinIssue, pinnedIssue } from "./run-issue.ts";
import {
  badIssue,
  issueKey,
  ledgerDirectory,
  namedIssue,
  type Environment,
} from "./run-key.ts";
import type { RunEvent } from "./runs.ts";

export type IssuePlace = {
  directory: string;
  run: string;
  cwd: string;
  env: Environment;
};

/** How the project reads issue keys: nodrail.yaml's `runs:`. */
export type IssueSettings = Pick<
  LocalHookOptions,
  "issuePattern" | "issuesOff"
>;

/** The run's events with what was recorded, and what the hook says of it. */
type Recorded = { events: RunEvent[]; notes: string };

/**
 * Marks kept next to a run's file, so a hook doesn't ask again what an
 * earlier one found: that the branch names no issue (`no-branch-issue`),
 * and that NODRAIL_ISSUE was already said not to be one (`bad-env-issue`).
 */
type Mark = "no-branch-issue" | "bad-env-issue";
const markFile = (place: Pick<IssuePlace, "directory" | "run">, mark: Mark) =>
  `${runFile(place.directory, place.run)}.${mark}`;
const marked = (place: Pick<IssuePlace, "directory" | "run">, mark: Mark) =>
  existsSync(markFile(place, mark));
function setMark(place: Pick<IssuePlace, "directory" | "run">, mark: Mark) {
  try {
    closeSync(openSync(markFile(place, mark), "a"));
  } catch {
    // Unmarked, the next call only asks again.
  }
}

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

/** NODRAIL_ISSUE, and its warning once per run when it isn't an issue key. */
function namedOnce(place: IssuePlace) {
  const named = namedIssue(place.env);
  if (!named || "issue" in named) return { named, warning: "" };
  if (marked(place, "bad-env-issue")) return { named, warning: "" };
  setMark(place, "bad-env-issue");
  return { named, warning: `${badIssue("NODRAIL_ISSUE")}\n` };
}

/**
 * Before a call is judged: NODRAIL_ISSUE, or, while the run has none, the
 * branch's. The branch is read only then, and never again once it named
 * none: once pinned, the run's issue is in its ledger. Nothing with
 * `runs.issues: false`. Throws when it can't be recorded.
 */
export function issueBeforeCall(
  place: IssuePlace,
  events: RunEvent[],
  options: IssueSettings & Pick<LocalHookOptions, "now">,
): Recorded {
  if (options.issuesOff) return { events, notes: "" };
  const { named, warning } = namedOnce(place);
  const declared = named && "issue" in named;
  if (!declared && (pinnedIssue(events) || marked(place, "no-branch-issue")))
    return { events, notes: warning };
  const issue = issueKey(place.cwd, place.env, {
    pattern: options.issuePattern,
  });
  if (!issue) setMark(place, "no-branch-issue");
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
  options: IssueSettings & Pick<LocalHookOptions, "now">,
): Recorded {
  if (options.issuesOff || judged.briefIssue === undefined)
    return { events, notes: "" };
  const issue = issueKeyOf(judged.briefIssue);
  if (!issue) return { events, notes: `${badIssue("the brief's issue")}\n` };
  return pinned(
    place,
    events,
    { issue, source: "brief" },
    options.now.toISOString(),
  );
}

/**
 * The issue that may leave the machine: a declared one, or one the
 * project's own pattern read from the branch. One the default pattern read
 * is the run's here only, as the branch name is.
 */
export function sharedIssue(issue: Issue | null, settings: IssueSettings) {
  if (!issue || settings.issuesOff) return null;
  return issue.source !== "branch" || settings.issuePattern
    ? issue.issue
    : null;
}

/** The run's issue as reports carry it, from its pinned events. */
export const reportedIssue = (
  events: readonly RunEvent[],
  settings: IssueSettings,
) => sharedIssue(pinnedIssue(events), settings);

/**
 * The issue a call's run works on now, as the call will find it pinned: the
 * one its ledger pinned when it was declared; else NODRAIL_ISSUE; else the
 * ledger's, read from the branch; else the branch's, unless an earlier call
 * found it names none. Null with none, or with `runs.issues: false`.
 */
export function currentIssue(
  cwd: string,
  run: string,
  env: Environment,
  settings: IssueSettings = {},
): Issue | null {
  if (settings.issuesOff) return null;
  const directory = ledgerDirectory(cwd, env);
  let pinnedNow: Issue | null = null;
  try {
    pinnedNow = pinnedIssue(readRun(directory, run));
  } catch {
    // Unreadable here; the run's own call refuses it with the reason.
  }
  if (pinnedNow && pinnedNow.source !== "branch") return pinnedNow;
  const named = namedIssue(env);
  if (named && "issue" in named) return { issue: named.issue, source: "env" };
  // Once pinned, the branch isn't read again: the session keeps its run.
  if (pinnedNow || marked({ directory, run }, "no-branch-issue"))
    return pinnedNow;
  return issueKey(cwd, env, { pattern: settings.issuePattern ?? null });
}

/** The run's issue key as its events pin it, or null. */
export const issueOf = (events: readonly RunEvent[]) =>
  pinnedIssue(events)?.issue ?? null;
