import "server-only";
import type { TokenType } from "@/contracts/v1/usage";
import { usdDecimal, usdUnits } from "@/lib/usd";

/**
 * What a model's tokens cost at the provider's published API prices, in USD
 * per million tokens, so measured usage that carries tokens but no cost
 * (Codex's events; a Claude Code `api_request` without `cost_usd`) gets an
 * estimate, kept as `cost_source = 'estimated'` and shown as such. Usage on
 * a subscription (ChatGPT, Claude) isn't billed per token: the estimate is
 * what the same tokens would cost on the API. Regional and batch rates
 * aren't modelled.
 *
 * An OpenAI request is priced at the processing tier it asked for, as
 * Codex reports it in `service_tier` (codex-rs/otel session_telemetry.rs,
 * 0.172.0): none or `default` is Standard, `priority` is Fast, `flex` is
 * Flex; any other tier has no estimate. Codex asks for `priority` on its
 * own for the models whose `default_service_tier` says so (gpt-6-sol and
 * gpt-6-luna in its 0.172.0 models.json).
 *
 * Cache writes are priced at the longest retention listed (OpenAI's 12h,
 * Anthropic's 1h write), since the telemetry doesn't say which applied: an
 * estimate errs high rather than letting a budget run over. An OpenAI model
 * listed with a 30m write price only is priced at that one, a lower bound
 * when the write was for longer; a model with no write price listed has no
 * estimate for a request that wrote to the cache. The models OpenAI lists
 * by context length ("<272K context length": gpt-5.5, gpt-5.4) are priced
 * below 272K prompt tokens only: their longer prompts have prices of their
 * own, not read here, so no estimate.
 *
 * A model that isn't here, or a token type or tier its price doesn't name,
 * gets no estimate: its cost stays unknown (null), never zero.
 *
 * Sources, read on PRICES_AS_OF:
 * - OpenAI: https://developers.openai.com/api/docs/pricing, "Flagship
 *   models", Short context: the Standard, Flex and Fast tabs' "All models"
 *   tables (input, cached input, 30m write, output) and the flagship
 *   tables' 12h write; "Specialized models", Codex, for the Codex models
 *   (Standard and Fast; the page lists no Flex for them).
 * - Anthropic: https://docs.claude.com/en/docs/about-claude/pricing (model
 *   pricing): base input, 1h cache writes, cache hits and output. Model ids
 *   from https://docs.claude.com/en/docs/about-claude/models/overview and
 *   https://docs.claude.com/en/docs/about-claude/model-deprecations.
 *
 * Changing a price changes estimates kept from then on, never those already
 * kept: bump PRICES_AS_OF with the sources re-read.
 */
export const PRICES_AS_OF = "2026-12-06";

/** USD per million tokens, as decimals. */
type Rates = {
  /** Uncached input. */
  input: string;
  /** Input read from the prompt cache. */
  cacheRead: string;
  /** Input written to the prompt cache, at the longest retention listed. */
  cacheCreation?: string;
  output: string;
  /** The largest prompt (input of every kind) these rates are for. */
  maxPromptTokens?: number;
};

/** Rates by prompt size, smallest first; the first that fits applies. */
type Price = readonly Rates[];

/** "Short" context: a prompt under 272K tokens. */
const UNDER_272K = 271_999;

/**
 * OpenAI rates: input, cached input, output, and the cache write if listed:
 * the 12h write, else the 30m one.
 */
const openai = (
  input: string,
  cacheRead: string,
  output: string,
  cacheCreation?: string,
): Price => [
  { input, cacheRead, output, ...(cacheCreation ? { cacheCreation } : {}) },
];

/** Rates the page lists for a prompt under 272K tokens only. */
const short = (price: Price): Price =>
  price.map((rates) => ({ ...rates, maxPromptTokens: UNDER_272K }));

const claude = (
  input: string,
  cacheCreation: string,
  cacheRead: string,
  output: string,
): Rates => ({ input, cacheCreation, cacheRead, output });

/** Several ids, one price. */
const alike = (ids: string[], price: Price) =>
  Object.fromEntries(ids.map((id) => [id, price]));

/** OpenAI's tiers, by what a request names in `service_tier`. */
const OPENAI: Readonly<Record<Tier, Readonly<Record<string, Price>>>> = {
  standard: {
    "gpt-6.2-astra": openai("8", "0.4", "40", "20"),
    "gpt-6.2-sol": openai("2", "0.1", "10", "5"),
    "gpt-6-astra": openai("10", "1", "50", "25"),
    "gpt-6.1-sol": openai("2", "0.1", "10", "5"),
    "gpt-6.1-terra": openai("1", "0.05", "5", "1.25"),
    "gpt-6-luna": openai("0.1", "0.01", "0.5", "0.125"),
    "gpt-6-sol": openai("2", "0.2", "10", "2.5"),
    "gpt-5.6-sol": openai("5", "0.5", "30", "6.25"),
    "gpt-5.6-terra": openai("2", "0.2", "12", "2.5"),
    "gpt-5.6-luna": openai("0.2", "0.02", "1.2", "0.25"),
    "gpt-5.5": short(openai("5", "0.5", "30")),
    "gpt-5.4": short(openai("2.5", "0.25", "15")),
    "gpt-5.4-mini": openai("0.75", "0.075", "4.5"),
    "gpt-5.3-codex": openai("1.75", "0.175", "14"),
    "gpt-5.2": openai("1.75", "0.175", "14"),
    "gpt-5.1": openai("1.25", "0.125", "10"),
    "gpt-5": openai("1.25", "0.125", "10"),
    "gpt-5-mini": openai("0.25", "0.025", "2"),
  },
  // Flex lists a 12h write for gpt-6-astra, gpt-6.1-sol, gpt-6.1-terra and
  // gpt-6-luna (its flagship table), so those are priced at it: gpt-6.1-terra's
  // $1.25 and gpt-6-luna's $0.125 are twice Flex's 30m write ($0.625,
  // $0.0625), and equal Standard's figures only because Standard lists no
  // 12h write for those two, so Standard prices them at its 30m write.
  flex: {
    "gpt-6-astra": openai("5", "0.5", "25", "12.5"),
    "gpt-6.1-sol": openai("1", "0.05", "5", "2.5"),
    "gpt-6.1-terra": openai("0.5", "0.025", "2.5", "1.25"),
    "gpt-6-luna": openai("0.05", "0.005", "0.25", "0.125"),
    "gpt-6-sol": openai("1", "0.1", "5", "1.25"),
    "gpt-5.6-sol": openai("2.5", "0.25", "15", "3.125"),
    "gpt-5.6-terra": openai("1", "0.1", "6", "1.25"),
    "gpt-5.6-luna": openai("0.1", "0.01", "0.6", "0.125"),
    "gpt-5.5": short(openai("2.5", "0.25", "15")),
    "gpt-5.4": short(openai("1.25", "0.13", "7.5")),
    "gpt-5.4-mini": openai("0.375", "0.0375", "2.25"),
    "gpt-5.2": openai("0.875", "0.0875", "7"),
    "gpt-5.1": openai("0.625", "0.0625", "5"),
    "gpt-5": openai("0.625", "0.0625", "5"),
    "gpt-5-mini": openai("0.125", "0.0125", "1"),
  },
  fast: {
    "gpt-6.2-astra": openai("16", "0.8", "80", "40"),
    "gpt-6.2-sol": openai("4", "0.2", "20", "10"),
    "gpt-6-astra": openai("20", "2", "100", "50"),
    "gpt-6.1-sol": openai("4", "0.2", "20", "10"),
    "gpt-6.1-terra": openai("2", "0.1", "10", "2.5"),
    "gpt-6-luna": openai("0.2", "0.02", "1", "0.25"),
    "gpt-6-sol": openai("4", "0.4", "20", "5"),
    "gpt-5.6-sol": openai("10", "1", "60", "12.5"),
    "gpt-5.6-terra": openai("4", "0.4", "24", "5"),
    "gpt-5.6-luna": openai("0.4", "0.04", "2.4", "0.5"),
    "gpt-5.5": short(openai("12.5", "1.25", "75")),
    "gpt-5.4": short(openai("5", "0.5", "30")),
    "gpt-5.4-mini": openai("1.5", "0.15", "9"),
    "gpt-5.3-codex": openai("3.5", "0.35", "28"),
    "gpt-5.2": openai("3.5", "0.35", "28"),
    "gpt-5.1": openai("2.5", "0.25", "20"),
    "gpt-5": openai("2.5", "0.25", "20"),
    "gpt-5-mini": openai("0.45", "0.045", "3.6"),
  },
};

/** Anthropic's standard rates. */
const ANTHROPIC: Readonly<Record<string, Price>> = {
  ...alike(
    ["claude-fable-5-2", "claude-mythos-5-2"],
    [claude("8", "16", "0.2", "40")],
  ),
  ...alike(
    ["claude-fable-5-1", "claude-mythos-5-1"],
    [claude("10", "20", "0.25", "50")],
  ),
  ...alike(
    ["claude-fable-5", "claude-mythos-5"],
    [claude("10", "20", "1", "50")],
  ),
  "claude-opus-5-5": [claude("4", "8", "0.2", "20")],
  ...alike(
    [
      "claude-opus-5",
      "claude-opus-4-8",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-opus-4-5",
      "claude-opus-4-5-20251101",
    ],
    [claude("5", "10", "0.5", "25")],
  ),
  ...alike(
    ["claude-opus-4-1", "claude-opus-4-1-20250805", "claude-opus-4-20250514"],
    [claude("15", "30", "1.5", "75")],
  ),
  "claude-sonnet-5-5": [claude("2", "4", "0.1", "10")],
  "claude-sonnet-5": [claude("2", "4", "0.2", "10")],
  ...alike(
    [
      "claude-sonnet-4-6",
      "claude-sonnet-4-5",
      "claude-sonnet-4-5-20250929",
      "claude-sonnet-4-20250514",
    ],
    [claude("3", "6", "0.3", "15")],
  ),
  "claude-haiku-5-5": [
    { ...claude("0.1", "0.2", "0.01", "0.5"), maxPromptTokens: 100_000 },
    claude("0.5", "1", "0.05", "2.5"),
  ],
  ...alike(
    ["claude-haiku-4-5", "claude-haiku-4-5-20251001"],
    [claude("1", "2", "0.1", "5")],
  ),
};

type Tier = "standard" | "flex" | "fast";

/** The tier a request's `service_tier` names, or null for one not priced. */
function tierOf(serviceTier: string | undefined): Tier | null {
  if (
    serviceTier === undefined ||
    serviceTier === "" ||
    serviceTier === "default"
  )
    return "standard";
  if (serviceTier === "priority") return "fast";
  if (serviceTier === "flex") return "flex";
  return null;
}

/** The model's price at the request's tier, if listed. */
function priceOf(model: string, serviceTier: string | undefined) {
  const tier = tierOf(serviceTier);
  if (tier === null) return undefined;
  return (
    OPENAI[tier][model] ?? (tier === "standard" ? ANTHROPIC[model] : undefined)
  );
}

const PER_MILLION = 1_000_000n;

/** Whole token counts, as text, by type. */
export type TokenCounts = Partial<Record<TokenType, string>>;

const PROMPT: readonly TokenType[] = ["input", "cacheRead", "cacheCreation"];

/**
 * The estimated USD cost of one request's tokens on `model` at the tier
 * `serviceTier` names, as a decimal exact to 1e-10 (rounded half up), or
 * null when the model, the tier, its rates for that prompt size, or the
 * rate of a token type it used is unknown.
 */
export function estimateCost(
  model: string | null,
  tokens: TokenCounts,
  serviceTier?: string,
): string | null {
  const price = model === null ? undefined : priceOf(model, serviceTier);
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

/** The models the table prices at Standard, for tests and the docs. */
export const pricedModels = () =>
  [...Object.keys(OPENAI.standard), ...Object.keys(ANTHROPIC)].sort();
