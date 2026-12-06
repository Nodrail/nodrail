/**
 * Measured usage: what the agents' own telemetry says a run or session
 * spent, apart from what an agent reported about itself. USD travels as a
 * decimal string, so nothing is rounded on the way.
 */

import type { ReportWindow } from "./reports";
import type { KeyBreakdown } from "./keys";

export const TOKEN_TYPES = [
  "input",
  "output",
  "cacheRead",
  "cacheCreation",
] as const;
export type TokenType = (typeof TOKEN_TYPES)[number];

/**
 * Where a cost came from: the agent's telemetry said it, or Nodrail
 * estimated it from the tokens at the model's list price (Codex reports
 * none). A token count is `reported`, or `unpriced` when its request got
 * no cost at all (a model or tier without a known price). Codex's token
 * counts kept before estimates are `unpriced_historic`: unpriced too, but
 * they never hold a spend budget. Ingest never writes that one.
 */
export const COST_SOURCES = [
  "reported",
  "estimated",
  "unpriced",
  "unpriced_historic",
] as const;
export type CostSource = (typeof COST_SOURCES)[number];

export const AGENT_SCOPES = ["main", "subagent", "auxiliary"] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

export type TokenCountsDto = {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
};

/** How much of a cost Nodrail estimated, and how much usage has none. */
type EstimatedPart = {
  /**
   * Of `costUsd`, what Nodrail estimated from tokens at list prices rather
   * than the telemetry reported; null when none of it was estimated.
   */
  estimatedCostUsd: string | null;
  /** Tokens of requests with no cost, reported or estimated: not in costUsd. */
  unpricedTokens: number;
};

export type UsageByModelDto = {
  model: string | null;
  costUsd: string | null;
  tokens: TokenCountsDto;
} & EstimatedPart;

export type RunUsageDto = {
  source: "telemetry";
  /**
   * Null when the telemetry measured tokens but no cost and no estimate
   * could be made (a model without a list price).
   */
  costUsd: string | null;
  tokens: TokenCountsDto;
  byModel: UsageByModelDto[];
  byScope: {
    main: TokenCountsDto;
    subagent: TokenCountsDto;
    auxiliary: TokenCountsDto;
  };
  /** The latest moment the counted telemetry covers. */
  measuredThrough: string | null;
} & EstimatedPart;

export const SPEND_RANGES = ["24h", "7d", "30d", "90d"] as const;
export type SpendRange = (typeof SPEND_RANGES)[number];

/** The spend range that covers an Insights window, day for day. */
export const spendRangeFor = (days: ReportWindow): SpendRange => `${days}d`;
/** The built-in breakdowns; any declared key is one too (`key.<name>`). */
export const SPEND_BREAKDOWNS = [
  "model",
  "person",
  "project",
  "agent",
] as const;
export type SpendBreakdown = (typeof SPEND_BREAKDOWNS)[number] | KeyBreakdown;

export type SpendBreakdownDto = {
  range: SpendRange;
  by: SpendBreakdown;
  rows: ({
    key: string;
    label: string;
    costUsd: string | null;
    tokens: TokenCountsDto;
  } & EstimatedPart)[];
};

/** How a page names where a usage figure comes from. */
export const MEASURED_USAGE_LABEL = "Measured · agent telemetry";
export const REPORTED_USAGE_LABEL = "Agent-reported";
