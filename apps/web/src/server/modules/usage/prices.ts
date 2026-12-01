import "server-only";
import type { TokenType } from "@/contracts/v1/usage";
import { usdDecimal, usdUnits } from "@/lib/usd";

/**
 * What a model's tokens cost at the provider's standard API list prices, in
 * USD per million tokens, so measured usage that carries tokens but no cost
 * (Codex's events; a Claude Code `api_request` without `cost_usd`) gets an
 * estimate, kept as `cost_source = 'estimated'` and shown as such. Usage on
 * a subscription (ChatGPT, Claude) isn't billed per token: the estimate is
 * what the same tokens would cost on the API. Batch, flex, fast and
 * regional rates, and long-context rates not listed, aren't modelled.
 *
 * A model that isn't here, or a token type its price doesn't name, gets no
 * estimate: its cost stays unknown (null), never zero.
 *
 * Sources, read on PRICES_AS_OF:
 * - OpenAI: https://developers.openai.com/api/docs/pricing (Standard tier,
 *   "All models"): input, cached input and output.
 * - Anthropic: https://docs.claude.com/en/docs/about-claude/pricing (model
 *   pricing): base input, 5-minute cache writes, cache hits and output.
 *   Model ids from https://docs.claude.com/en/docs/about-claude/models/overview
 *   and https://docs.claude.com/en/docs/about-claude/model-deprecations.
 *
 * Changing a price changes estimates kept from then on, never those already
 * kept: bump PRICES_AS_OF with the sources re-read.
 */
export const PRICES_AS_OF = "2026-12-01";

/** USD per million tokens, as decimals. */
type Rates = {
  /** Uncached input. */
  input: string;
  /** Input read from the prompt cache. */
  cacheRead: string;
  /** Input written to the prompt cache; OpenAI's telemetry reports none. */
  cacheCreation?: string;
  output: string;
  /** The largest prompt (input of every kind) these rates are for. */
  maxPromptTokens?: number;
};

/** Rates by prompt size, smallest first; the first that fits applies. */
type Price = readonly Rates[];

const openai = (input: string, cacheRead: string, output: string): Rates => ({
  input,
  cacheRead,
  output,
});

const claude = (
  input: string,
  cacheCreation: string,
  cacheRead: string,
  output: string,
): Rates => ({ input, cacheCreation, cacheRead, output });

/** Several ids, one price. */
const alike = (ids: string[], price: Price) =>
  Object.fromEntries(ids.map((id) => [id, price]));

/** "<272K context length": the prompt stays under 272,000 tokens. */
const UNDER_272K = 271_999;

const PRICES: Readonly<Record<string, Price>> = {
  // OpenAI, Standard tier.
  "gpt-6.2-astra": [openai("8", "0.4", "40")],
  "gpt-6.2-sol": [openai("2", "0.1", "10")],
  "gpt-6-astra": [openai("10", "1", "50")],
  "gpt-6.1-sol": [openai("2", "0.1", "10")],
  "gpt-6.1-terra": [openai("1", "0.05", "5")],
  "gpt-6-luna": [openai("0.1", "0.01", "0.5")],
  "gpt-6-sol": [openai("2", "0.2", "10")],
  "gpt-5.6-sol": [openai("4", "0.4", "20")],
  "gpt-5.6-terra": [openai("2", "0.2", "12")],
  "gpt-5.6-luna": [openai("0.2", "0.02", "1.2")],
  "gpt-5.5": [{ ...openai("5", "0.5", "30"), maxPromptTokens: UNDER_272K }],
  "gpt-5.4": [{ ...openai("2.5", "0.25", "15"), maxPromptTokens: UNDER_272K }],
  "gpt-5.4-mini": [openai("0.75", "0.075", "4.5")],
  "gpt-5.2": [openai("1.75", "0.175", "14")],
  "gpt-5.1": [openai("1.25", "0.125", "10")],
  "gpt-5": [openai("1.25", "0.125", "10")],
  "gpt-5-mini": [openai("0.25", "0.025", "2")],
  // Anthropic.
  ...alike(
    ["claude-fable-5-2", "claude-mythos-5-2"],
    [claude("8", "10", "0.2", "40")],
  ),
  ...alike(
    ["claude-fable-5-1", "claude-mythos-5-1"],
    [claude("10", "12.5", "0.25", "50")],
  ),
  ...alike(
    ["claude-fable-5", "claude-mythos-5"],
    [claude("10", "12.5", "1", "50")],
  ),
  "claude-opus-5-5": [claude("4", "5", "0.2", "20")],
  ...alike(
    [
      "claude-opus-5",
      "claude-opus-4-8",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-opus-4-5",
      "claude-opus-4-5-20251101",
    ],
    [claude("5", "6.25", "0.5", "25")],
  ),
  ...alike(
    ["claude-opus-4-1", "claude-opus-4-1-20250805", "claude-opus-4-20250514"],
    [claude("15", "18.75", "1.5", "75")],
  ),
  "claude-sonnet-5-5": [claude("2", "2.5", "0.1", "10")],
  "claude-sonnet-5": [claude("2", "2.5", "0.2", "10")],
  ...alike(
    [
      "claude-sonnet-4-6",
      "claude-sonnet-4-5",
      "claude-sonnet-4-5-20250929",
      "claude-sonnet-4-20250514",
    ],
    [claude("3", "3.75", "0.3", "15")],
  ),
  "claude-haiku-5-5": [
    { ...claude("0.1", "0.125", "0.01", "0.5"), maxPromptTokens: 100_000 },
    claude("0.5", "0.625", "0.05", "2.5"),
  ],
  ...alike(
    ["claude-haiku-4-5", "claude-haiku-4-5-20251001"],
    [claude("1", "1.25", "0.1", "5")],
  ),
};

const PER_MILLION = 1_000_000n;

/** Whole token counts, as text, by type. */
export type TokenCounts = Partial<Record<TokenType, string>>;

const PROMPT: readonly TokenType[] = ["input", "cacheRead", "cacheCreation"];

/**
 * The estimated USD cost of one request's tokens on `model`, as a decimal
 * exact to 1e-10 (rounded half up), or null when the model, its rates for
 * that prompt size, or the rate of a token type it used is unknown.
 */
export function estimateCost(
  model: string | null,
  tokens: TokenCounts,
): string | null {
  const price = model === null ? undefined : PRICES[model];
  if (!price) return null;
  const counts = Object.entries(tokens).map(
    ([type, count]) => [type as TokenType, BigInt(count ?? "0")] as const,
  );
  const prompt = counts
    .filter(([type]) => PROMPT.includes(type))
    .reduce((sum, [, count]) => sum + count, 0n);
  const rates = price.find(
    (each) =>
      each.maxPromptTokens === undefined ||
      prompt <= BigInt(each.maxPromptTokens),
  );
  if (!rates) return null;
  let cost = 0n;
  for (const [type, count] of counts) {
    if (count === 0n) continue;
    const rate = rates[type];
    if (rate === undefined) return null;
    cost += count * usdUnits(rate);
  }
  return usdDecimal((cost * 2n + PER_MILLION) / (2n * PER_MILLION));
}

/** The models the table prices, for tests and the docs. */
export const pricedModels = () => Object.keys(PRICES).sort();
