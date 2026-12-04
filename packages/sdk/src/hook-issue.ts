// What a call records of its run's issue key, in the run's lock: before it
// is judged, the issue NODRAIL_ISSUE or the branch names; after, the one a
// dispatch's declared brief gives, when the dispatch goes ahead. And where
// it goes: to a connected control plane always (it has the run's raw key,
// which names the branch, anyway); in reports, only a declared key or one
// the project's own pattern read.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DEFAULT_ISSUE_PATTERN, issueKeyOf, type Issue } from "./issue-key.ts";
import { readRun, record, runFile } from "./ledger.ts";
import type { Judged, LocalHookOptions } from "./local-hook.ts";
import { hasContracts, runLimitsOf, type PolicyDocument } from "./policies.ts";
import { ignoredIssue, pinIssue, pinnedIssue } from "./run-issue.ts";
import {
  badIssue,
  currentBranch,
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
> & { defaultIssuePattern?: boolean };

/** Whether a policy still uses the legacy session limit keyed by issue. */
export const hasIssueRunLimit = (document: PolicyDocument) =>
  runLimitsOf(document).some((limit) => limit.across === "issue");

/** An explicitly configured compatibility binding for a validated brief. */
export function legacyBriefIssue(
  options: Pick<LocalHookOptions, "document" | "issuesOff" | "issuePattern">,
  dispatched: string,
  brief: unknown,
): Pick<Judged, "briefIssue"> {
  const { document, issuePattern, issuesOff } = options;
  if (issuesOff || (issuePattern == null && !hasIssueRunLimit(document)))
    return {};
  if (
    !brief ||
    typeof brief !== "object" ||
    !Object.hasOwn(brief, "issue") ||
    !hasContracts(document) ||
    document.briefs?.[dispatched]?.shape.properties.issue?.classification !==
      null
  )
    return {};
  return { briefIssue: (brief as Record<string, unknown>).issue };
}

const readsBranch = (options: IssueSettings) =>
  options.issuePattern != null || options.defaultIssuePattern !== false;

/** The run's events with what was recorded, and what the hook says of it. */
type Recorded = { events: RunEvent[]; notes: string };

/**
 * Marks kept next to a run's file, so a hook doesn't ask again what an
 * earlier one found: that the branch, as read with this pattern, names no
 * issue (`no-branch-issue`, holding the pattern's digest), and that
 * NODRAIL_ISSUE was already said not to be one (`bad-env-issue`). A mark
 * outlives neither its run's file (a new run with the same key starts
 * clean) nor, for the branch, the pattern it was read with.
 */
type Mark = "no-branch-issue" | "bad-env-issue";
type Marked = Pick<IssuePlace, "directory" | "run">;
const markFile = (place: Marked, mark: Mark) =>
  `${runFile(place.directory, place.run)}.${mark}`;

function marked(place: Marked, mark: Mark, content: string) {
  const file = markFile(place, mark);
  if (!existsSync(file)) return false;
  if (!existsSync(runFile(place.directory, place.run))) {
    rmSync(file, { force: true });
    return false;
  }
  try {
    return readFileSync(file, "utf8") === content;
  } catch {
    return false;
  }
}

function setMark(place: Marked, mark: Mark, content: string) {
  try {
    writeFileSync(markFile(place, mark), content);
  } catch {
    // Unmarked, the next call only asks again.
  }
}

/** What a `no-branch-issue` mark holds: the pattern the branch was read with. */
const patternMark = (pattern: string | null | undefined) =>
  createHash("sha256")
    .update(pattern ?? DEFAULT_ISSUE_PATTERN)
    .digest("hex")
    .slice(0, 32);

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
  if (marked(place, "bad-env-issue", "1")) return { named, warning: "" };
  setMark(place, "bad-env-issue", "1");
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
  const pattern = patternMark(options.issuePattern);
  if (
    !declared &&
    (pinnedIssue(events) || marked(place, "no-branch-issue", pattern))
  )
    return { events, notes: warning };
  const readBranch = readsBranch(options);
  const issue = declared
    ? ({ issue: named.issue, source: "env" } as const)
    : readBranch
      ? issueKey(place.cwd, place.env, { pattern: options.issuePattern })
      : null;
  // Only a branch read that named none: no branch at all (a detached HEAD,
  // a rebase, git failing) may name one later.
  if (readBranch && !issue && currentBranch(place.cwd))
    setMark(place, "no-branch-issue", pattern);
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
 * The run's issue as it is told on: its key, and whether it may go in
 * reports (OTLP spans, which name the run only by its hash): a declared
 * key, or one the project's own pattern read. A connected control plane
 * is told the key either way; with `runs.issues: false`, none.
 */
export type IssueReport = { issue: string; shared: boolean };

export function issueReport(
  issue: Issue | null,
  settings: IssueSettings,
): IssueReport | null {
  if (!issue || settings.issuesOff) return null;
  return {
    issue: issue.issue,
    shared: issue.source !== "branch" || Boolean(settings.issuePattern),
  };
}

/** The issue that may go in reports, or null: see issueReport. */
export const sharedIssue = (issue: Issue | null, settings: IssueSettings) => {
  const told = issueReport(issue, settings);
  return told?.shared ? told.issue : null;
};

/** The run's issue as its pinned events tell it on. */
export const reportedIssue = (
  events: readonly RunEvent[],
  settings: IssueSettings,
) => issueReport(pinnedIssue(events), settings);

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
  if (!readsBranch(settings)) return pinnedNow;
  // Once pinned, the branch isn't read again: the session keeps its run.
  const pattern = patternMark(settings.issuePattern);
  if (pinnedNow || marked({ directory, run }, "no-branch-issue", pattern))
    return pinnedNow;
  return issueKey(cwd, env, { pattern: settings.issuePattern ?? null });
}

/** The run's issue key as its events pin it, or null. */
export const issueOf = (events: readonly RunEvent[]) =>
  pinnedIssue(events)?.issue ?? null;
