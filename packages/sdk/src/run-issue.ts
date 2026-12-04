// A run's issue key, pinned in its ledger: the first one stands, so the
// run's cost, verdicts and outcomes all add up under one issue. Pure.
import { z } from "zod";
import { ISSUE_KEY, issueSources, type Issue } from "./issue-key.ts";
import type { RunEvent } from "./runs.ts";

/**
 * The issue the run works on (`ENG-123`), pinned by its first one: from
 * NODRAIL_ISSUE, a dispatch's declared brief or the branch name. A key read
 * from the branch only stands until one is declared; a declared one stands
 * for the rest of the run. A later declared key that differs is kept with
 * `ignored`, as a warning, and never used.
 */
export const runIssueEvent = z
  .object({
    type: z.literal("run.issue"),
    at: z.iso.datetime({ offset: true }),
    issue: z.string().regex(ISSUE_KEY),
    source: z.enum(issueSources),
    ignored: z.literal(true).optional(),
  })
  .strict();
export type RunIssue = z.infer<typeof runIssueEvent>;

/** The run's issue: its latest pin that wasn't ignored, or null. */
export function pinnedIssue(events: readonly RunEvent[]): Issue | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type === "run.issue" && !event.ignored)
      return { issue: event.issue, source: event.source };
  }
  return null;
}

/**
 * What the run records of the issue this call names, if anything. A run
 * with no issue is pinned to it. A key read from the branch is provisional:
 * the first declared one (NODRAIL_ISSUE or a brief) replaces it once, even
 * when it is the same key, so it stands as declared. A
 * declared one stands: a different key declared later is recorded once as
 * `ignored`, a warning a person can read with `nodrail-policy runs show`,
 * and never used. A different branch says nothing: the session keeps its run.
 */
export function pinIssue(
  events: readonly RunEvent[],
  named: Issue | null,
  at: string,
): RunIssue | null {
  if (!named) return null;
  const pinned = pinnedIssue(events);
  const entry: RunIssue = { type: "run.issue", at, ...named };
  if (!pinned) return entry;
  if (named.source === "branch") return null;
  // A declared key replaces one read from the branch, even the same key:
  // declared, it stands, and a different one later is ignored.
  if (pinned.source === "branch") return entry;
  if (pinned.issue === named.issue) return null;
  const warned = events.some(
    (event) =>
      event.type === "run.issue" &&
      event.ignored &&
      event.issue === named.issue,
  );
  return warned ? null : { ...entry, ignored: true };
}

/** The warning an ignored key gives on the hook's error output. */
export const ignoredIssue = (entry: RunIssue, pinned: Issue) =>
  `Nodrail: this run works on issue ${pinned.issue}, so the ${entry.source === "env" ? "NODRAIL_ISSUE" : "brief's"} issue ${entry.issue} is ignored. Start another run (NODRAIL_RUN) for another issue.\n`;
