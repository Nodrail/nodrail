import type { PrOutcomeDto } from "@/contracts/v1/outcomes";
import { usdLabel } from "@/features/usage/presentation";

/** "acme/shop#42". */
export const prLabel = (o: Pick<PrOutcomeDto, "repository" | "prNumber">) =>
  `${o.repository}#${o.prNumber}`;

/** Where a merged PR stands now, in a word or three. */
export function outcomeState(o: PrOutcomeDto) {
  if (o.reverted) return "Reverted";
  if (o.churnedLines === null) return "Churn window open";
  return o.survived ? "Survived" : "Churned";
}

/** "12 %"; a dash when nothing could be counted. */
export const percentLabel = (share: number | null) =>
  share === null ? "—" : `${Math.round(share * 100)} %`;

/** "3 of 4 (75 %)"; "0" alone when there was nothing to count from. */
export const countOfLabel = (part: number, whole: number) =>
  whole === 0 ? "0" : `${part} of ${whole} (${percentLabel(part / whole)})`;

/** "12 of 80 added lines changed again"; why it isn't known yet otherwise. */
export const churnLabel = (o: PrOutcomeDto) =>
  o.churnedLines === null
    ? "Not known until its churn window passes"
    : `${o.churnedLines} of ${o.linesAdded} added lines changed again`;

/** "PR acme/shop#42 · survived · $0.42 measured". */
export function outcomeLine(o: PrOutcomeDto) {
  const cost = usdLabel(o.costUsd);
  return [
    `PR ${prLabel(o)}`,
    o.mergedUnmodified ? "merged unmodified" : "merged with changes",
    outcomeState(o).toLowerCase(),
    ...(cost ? [`${cost} measured`] : []),
  ].join(" · ");
}
