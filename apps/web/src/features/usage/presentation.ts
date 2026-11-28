import {
  TOKEN_TYPES,
  type TokenCountsDto,
  type TokenType,
} from "@/contracts/v1/usage";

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

/** "$0.05 · 37.6K tokens"; "None" when nothing was measured. */
export function usageLabel(usage: {
  costUsd: string | null;
  tokens: TokenCountsDto;
}) {
  const tokens = totalTokens(usage.tokens);
  const parts = [
    ...(usage.costUsd !== null ? [usdLabel(usage.costUsd)!] : []),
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
