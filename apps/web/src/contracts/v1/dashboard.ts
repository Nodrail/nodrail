import type { RunConflictDto } from "./coordination";
import type { RunSummaryDto } from "./runs";
import type { RunStopDto } from "./stops";
import type { TelemetryBudgetStandingDto } from "./telemetry-budgets";
import type { TokenCountsDto } from "./usage";

// One console (M6): the overview's dashboard, and everything one run page
// shows. Reads only: each figure comes from what the earlier milestones
// record (measured usage, PR outcomes, live sessions, stops and loop
// guards), and nothing here changes a run.

/** How far back a loop guard's denial makes a run stuck. */
export const STUCK_GUARD_WINDOW_MINUTES = 60;
/** How many runs each of the dashboard's lists shows; its total counts them all. */
export const DASHBOARD_LIST_LIMIT = 10;
/** The window cost per surviving PR is read over. */
export const DASHBOARD_OUTCOME_RANGE = "30d" as const;

/** A run as the dashboard names it: its key, unless that is a session's. */
export type DashboardRunDto = {
  /** The run's key when it names a branch or a set run, else its digest. */
  run: string;
  /** The connected run, for its page; null when none is known by that key. */
  runId: string | null;
};

/**
 * A run that needs a look: every live session idle (no tool call past the
 * environment's threshold, spending nothing), or a loop guard denied one of
 * its calls in the last hour. A run can be stuck for both reasons.
 */
export type StuckRunDto = DashboardRunDto & {
  reasons: ("idle" | "guard")[];
  /** The guard that denied last, by the id its file declares. */
  guard: string | null;
  /**
   * The newest sign: the guard's latest denial, else the last tool call;
   * null for an idle run that never made one.
   */
  since: string | null;
};

export type StoppedRunDto = DashboardRunDto & { stop: RunStopDto };

/** A list the dashboard shows the first of, and how many there are. */
export type CountedDto<T> = { total: number; runs: T[] };

/** `GET /api/v1/overview/dashboard?environment=`. */
export type OverviewDashboardDto = {
  /**
   * Measured spend since midnight UTC, through effectiveUsage(). A point
   * counts whole on the day its window ends, as Insights counts it.
   */
  spendToday: {
    since: string;
    costUsd: string | null;
    /** Of costUsd, what was estimated at list prices (Codex). */
    estimatedCostUsd: string | null;
    /** Tokens of requests with no cost, reported or estimated. */
    unpricedTokens: number;
    tokens: TokenCountsDto;
    measuredThrough: string | null;
  };
  /** PRs merged in the last 30 days, and what each surviving one cost. */
  costPerSurvivingPr: {
    range: typeof DASHBOARD_OUTCOME_RANGE;
    costUsd: string | null;
    merged: number;
    surviving: number;
  };
  /** Runs with a live session now, and how many of them are idle. */
  activeRuns: { total: number; idle: number };
  stuckRuns: CountedDto<StuckRunDto>;
  /** Runs a person or a loop guard has stopped now, the latest first. */
  stoppedRuns: CountedDto<StoppedRunDto>;
  /** Pairs of active runs that touched the same paths (by digest). */
  conflicts: RunConflictDto[];
};

/**
 * What a loop guard did in a run: denied a call (`denied`), or denied one
 * and stopped the run (`stopped`). `id` is the guard's id as its rules file
 * declares it.
 */
export type RunGuardEventDto = {
  id: string;
  kind: "denied" | "stopped";
  at: string;
};

/** The most guard events one run page lists, the newest. */
export const RUN_GUARD_EVENTS_LIMIT = 50;
/** The most overlapping runs one run page lists. */
export const RUN_OVERLAPS_LIMIT = 20;

/**
 * `GET /api/v1/runs/{id}/overview`: the run's summary (with its measured
 * usage, stop, live activity and PR outcome) and the rest of its page:
 * where the live version's telemetry budgets stand for it, what its loop
 * guards did, and which other runs touched the same paths.
 */
export type RunOverviewDto = RunSummaryDto & {
  /**
   * The live version's telemetry budgets as they count this run. Empty
   * for a person who sees only their own usage, as on the Budgets page.
   */
  budgets: TelemetryBudgetStandingDto[];
  guards: RunGuardEventDto[];
  /** This run first in each pair, the most shared paths first. */
  overlaps: RunConflictDto[];
};
