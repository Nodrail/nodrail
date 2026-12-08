import { z } from "zod";
import { jobName, jobOutcomes } from "./job-runs";
import { keyFilters } from "./keys";

/**
 * Activity's views: each Cloud event, the runs they belong to, what
 * installations reported their local hooks did (evidence, not Cloud state),
 * or the runs working now (live).
 */
export const activityViews = ["events", "runs", "local", "live"] as const;
/**
 * What kind of event: decisions, those with a client report, those whose
 * report says an action ran that Nodrail never allowed, or changes.
 */
export const activityKinds = [
  "all",
  "decisions",
  "reports",
  "mismatches",
  "changes",
] as const;
/** What happened to the action; "held" is any action a gate or budget held. */
export const outcomeFilters = ["all", "allowed", "denied", "held"] as const;
export const activityRanges = ["all", "24h", "7d", "30d"] as const;
/** How a job's run stands now (J3): any, or its newest attempt's outcome. */
export const jobOutcomeFilters = ["all", ...jobOutcomes] as const;

export type ActivityView = (typeof activityViews)[number];
export type ActivityKind = (typeof activityKinds)[number];
export type OutcomeFilter = (typeof outcomeFilters)[number];
export type ActivityRange = (typeof activityRanges)[number];
export type JobOutcomeFilter = (typeof jobOutcomeFilters)[number];

/** How far back each range reaches, as a Postgres interval. */
export const rangeIntervals: Record<Exclude<ActivityRange, "all">, string> = {
  "24h": "24 hours",
  "7d": "7 days",
  "30d": "30 days",
};

/**
 * Read from the URL, so anything unrecognised means "no filter". A run that
 * is not a run is the exception: the page answers 404 for it.
 */
export const checkToken = z.string().regex(/^nodrail-check-[a-f0-9]{16}$/);

export const activityQuery = z.object({
  kind: z.enum(activityKinds).catch("all"),
  outcome: z.enum(outcomeFilters).catch("all"),
  agent: z.string().trim().max(100).catch(""),
  run: z.string().trim().max(64).catch(""),
  /** Runs with these values of declared keys (`{issue: "ENG-123"}`); the runs view only. */
  keys: keyFilters.catch({}),
  /** Runs of this declared job; the runs view only. */
  job: z.union([jobName, z.literal("")]).catch(""),
  /** Runs whose job's newest attempt stands so; the runs view only. */
  job_outcome: z.enum(jobOutcomeFilters).catch("all"),
  range: z.enum(activityRanges).catch("all"),
  q: z.string().trim().max(200).catch(""),
  check_token: checkToken.optional().catch(undefined),
  cursor: z.string().max(200).optional().catch(undefined),
});

export type ActivityQuery = z.infer<typeof activityQuery>;

/** Most events an export carries: the newest that match. */
export const EXPORT_LIMIT = 10_000;
export const exportFormats = ["csv", "json"] as const;
export type ExportFormat = (typeof exportFormats)[number];
