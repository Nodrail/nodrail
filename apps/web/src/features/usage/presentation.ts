import {
  TOKEN_TYPES,
  type TokenCountsDto,
  type TokenType,
} from "@/contracts/v1/usage";
import { usdUnits } from "@/lib/usd";

/** How each token type reads on a page. */
export const tokenTypeLabels: Record<TokenType, string> = {
  input: "Input",
  output: "Output",
  cacheRead: "Cache read",
  cacheCreation: "Cache write",
};

const compact = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});

export const totalTokens = (tokens: TokenCountsDto) =>
  TOKEN_TYPES.reduce((sum, type) => sum + tokens[type], 0);

/** "41.2K tokens"; a count alone reads "1 token". */
export const tokensLabel = (count: number) =>
  `${compact.format(count)} ${count === 1 ? "token" : "tokens"}`;

/**
 * USD from a decimal string: "$1.80", and below a cent "$0.0042", so a
 * small run never reads as free; null when nothing measured a cost.
 */
export function usdLabel(usd: string | null): string | null {
  if (usd === null) return null;
  const value = Number(usd);
  if (value === 0) return "$0.00";
  if (value < 0.01) return `$${value.toPrecision(2).replace(/0+$/, "")}`;
  return `$${value.toFixed(2)}`;
}

export type MeasuredCost = {
  costUsd: string | null;
  /** Of costUsd, what was estimated at list prices; null when none was. */
  estimatedCostUsd: string | null;
  /** Tokens of requests with no cost at all: not in costUsd. */
  unpricedTokens: number;
};

/**
 * What a cost leaves out or guesses: "estimated" when all of it was,
 * "incl. $0.40 estimated" when part was, and "some usage unpriced" when
 * some tokens have no cost at all; null when none of that applies.
 */
export function estimatedNote(measured: MeasuredCost) {
  const { costUsd, estimatedCostUsd, unpricedTokens } = measured;
  const estimated =
    estimatedCostUsd !== null && usdUnits(estimatedCostUsd) > 0n;
  const notes = [
    ...(!estimated
      ? []
      : costUsd !== null && usdUnits(estimatedCostUsd) === usdUnits(costUsd)
        ? ["estimated"]
        : [`incl. ${usdLabel(estimatedCostUsd)} estimated`]),
    ...(unpricedTokens > 0 ? ["some usage unpriced"] : []),
  ];
  return notes.length ? notes.join(", ") : null;
}

/**
 * A measured cost with what it leaves out or guesses: "$1.80", "$1.80
 * (estimated)", "$1.80 (incl. $0.40 estimated, some usage unpriced)"; null
 * when nothing measured a cost.
 */
export function costLabel(measured: MeasuredCost) {
  const cost = usdLabel(measured.costUsd);
  const note = estimatedNote(measured);
  return cost !== null && note ? `${cost} (${note})` : cost;
}

/** "$0.05 · 37.6K tokens"; "None" when nothing was measured. */
export function usageLabel(usage: MeasuredCost & { tokens: TokenCountsDto }) {
  const tokens = totalTokens(usage.tokens);
  const parts = [
    ...(usage.costUsd !== null ? [costLabel(usage)!] : []),
    ...(tokens > 0 ? [tokensLabel(tokens)] : []),
  ];
  return parts.length ? parts.join(" · ") : "None";
}

/** Agent-reported usage from a step's receipt: numbers as the agent said. */
export function reportedLabel(usd: number | null, tokens: number | null) {
  const parts = [
    ...(usd !== null ? [`$${usd.toFixed(2)}`] : []),
    ...(tokens !== null ? [tokensLabel(tokens)] : []),
  ];
  return parts.length ? parts.join(" · ") : null;
}
