import {
  SURVIVING_CHURN_SHARE,
  type OutcomeInsightRowDto,
  type PrOutcomeDto,
} from "@/contracts/v1/outcomes";
import { addUsd, divideUsd } from "./usd";

/**
 * What a set of merged PRs adds up to: how many were merged unmodified,
 * reverted or survived, the churn rate, and cost per merged and surviving
 * PR. The server sums each breakdown row and the totals with it, over the
 * same PRs, so the two never disagree.
 *
 * The counts take every PR; the costs take only the PRs with a measured
 * cost, over how many of those merged or survived. A PR no measured usage
 * worked on (written by hand, or by usage the reader can't see) has no
 * cost to share, so counting it would understate every cost per PR.
 */

/**
 * Not reverted, and its churn window passed with at most half its added
 * lines changed again. Unknown, and so false, while the window is open.
 */
export const survived = (o: {
  reverted: boolean;
  churnedLines: number | null;
  linesAdded: number;
}) =>
  !o.reverted &&
  o.churnedLines !== null &&
  o.churnedLines <= o.linesAdded * SURVIVING_CHURN_SHARE;

/** Its fate is known: reverted, or its churn window passed. */
const settled = (o: PrOutcomeDto) => o.reverted || o.churnedLines !== null;

export type OutcomeStats = Omit<
  OutcomeInsightRowDto,
  "key" | "label" | "runs" | "mergeRate"
>;

export function outcomeStats(prs: PrOutcomeDto[]): OutcomeStats {
  let cost: string | null = null;
  let settledCost: string | null = null;
  let measured = 0;
  let measuredSurviving = 0;
  let churned = 0;
  let added = 0;
  let windowsPassed = 0;
  for (const pr of prs) {
    if (pr.costUsd !== null) {
      cost = addUsd(cost, pr.costUsd);
      measured += 1;
      if (settled(pr)) settledCost = addUsd(settledCost, pr.costUsd);
      if (pr.survived) measuredSurviving += 1;
    }
    if (pr.churnedLines !== null) {
      windowsPassed += 1;
      churned += pr.churnedLines;
      added += pr.linesAdded;
    }
  }
  const surviving = prs.filter((pr) => pr.survived).length;
  return {
    merged: prs.length,
    mergedUnmodified: prs.filter((pr) => pr.mergedUnmodified).length,
    reverted: prs.filter((pr) => pr.reverted).length,
    surviving,
    churnRate: windowsPassed === 0 ? null : added === 0 ? 0 : churned / added,
    costPerMergedUsd: divideUsd(cost, measured),
    costPerSurvivingUsd: divideUsd(settledCost, measuredSurviving),
  };
}
