// Compiling telemetry budgets (engine level 6): `spend` or `tokens` with
// `source: telemetry`, what the agents' own usage telemetry measured. The
// compiled budget goes in a version 5 document's `limits` (compile-runs.ts
// places it); this only reads its fields, or says why they can't be read.
import { isTimeZone } from "./budget-windows.ts";
import type { BudgetFields } from "./run-entries.ts";
import {
  TOKEN_TYPES,
  modelGlob,
  type ModelLever,
  type TelemetryMeasure,
  type TokenType,
} from "./telemetry-budget.ts";

/** Whether a budget entry is a telemetry budget. */
export const isTelemetryEntry = (budget: BudgetFields) =>
  budget.spend !== undefined ||
  (typeof budget.tokens === "object" && budget.tokens !== null) ||
  budget.models !== undefined ||
  budget.across === "person";

/** Fields a telemetry budget has no use for, and why. */
const REFUSED: [keyof BudgetFields, string][] = [
  [
    "usd",
    "usd is an agent-reported amount; measured spend is spend: { source: telemetry }, in usd_cents.",
  ],
  ["tool_calls", "tool_calls is counted by the hook, not by telemetry."],
  ["count", "count is counted by the hook, not by telemetry."],
  ["sum", "sum is counted by the hook, not by telemetry."],
  ["source", "the source is in spend or tokens: { source: telemetry }."],
  [
    "step_agent",
    "telemetry measures the whole run, every agent in it, so it can't be held to one step's agent.",
  ],
  ["warn_at", "warn_at is for agent-reported budgets."],
];

const isModel = (model: string) => modelGlob.safeParse(model).success;
const MODEL =
  "A model is a name such as claude-opus-4-1, or a glob with * such as claude-opus-*.";

/** A model glob, null for every model, or why it isn't one. */
function modelOf(
  model: string | undefined,
): string | null | { problem: string } {
  if (model === undefined) return null;
  return isModel(model) ? model : { problem: MODEL };
}

/** The token types counted (every one by default), or why they can't be. */
function typesOf(types: string[] | undefined): TokenType[] | string {
  const named = types ?? [...TOKEN_TYPES];
  const known = new Set<string>(TOKEN_TYPES);
  if (!named.length || named.some((type) => !known.has(type)))
    return `Token types are ${TOKEN_TYPES.join(", ")}.`;
  if (new Set(named).size !== named.length) return "Name each token type once.";
  return named as TokenType[];
}

function measureOf(budget: BudgetFields): TelemetryMeasure | string {
  const tokens =
    typeof budget.tokens === "object" && budget.tokens !== null
      ? budget.tokens
      : null;
  if (budget.spend !== undefined && budget.tokens !== undefined)
    return "A telemetry budget counts one thing: spend or tokens.";
  const counted = budget.spend ?? tokens;
  if (!counted)
    return "A telemetry budget counts spend: { source: telemetry } or tokens: { source: telemetry }.";
  const model = modelOf(counted.model);
  if (model !== null && typeof model === "object") return model.problem;
  if (!tokens) return { kind: "spend", model };
  const types = typesOf(tokens.types);
  if (typeof types === "string") return types;
  return { kind: "telemetry_tokens", types, model };
}

function leversOf(budget: BudgetFields): ModelLever[] | string {
  const levers = budget.models ?? [];
  if (levers.length > 20) return "A budget has at most 20 model levers.";
  for (const lever of levers) {
    if (!isModel(lever.model)) return MODEL;
    const percent = lever.deny_subagents_at_percent;
    if (!Number.isInteger(percent) || percent < 1 || percent > 100)
      return "deny_subagents_at_percent is a whole number from 1 to 100.";
  }
  return levers.map((lever) => ({
    model: lever.model,
    atPercent: lever.deny_subagents_at_percent,
  }));
}

function windowOf(budget: BudgetFields) {
  const per = budget.per!;
  if (per === "step")
    return "telemetry measures runs and days, not steps: use per: run or per: day.";
  if (per === "day") {
    if (!budget.timezone)
      return "per: day needs timezone, an IANA name such as Europe/Madrid.";
    if (!isTimeZone(budget.timezone))
      return `${budget.timezone} isn't an IANA timezone.`;
    if (!budget.across)
      return "per: day needs across: run (this run today), environment (every run's) or person (each person's).";
  } else if (budget.timezone !== undefined)
    return "Only per: day has a timezone.";
  return {
    per,
    timezone: budget.timezone ?? null,
    across: budget.across ?? "run",
  };
}

/**
 * A telemetry budget's compiled fields (all but id, name and agent), or why
 * the entry can't be one. USD is allowed here only: it is measured, never
 * what an agent says it spent.
 */
export function telemetryFields(
  budget: BudgetFields,
): Record<string, unknown> | string {
  const refused = REFUSED.find(([field]) => budget[field] !== undefined);
  if (refused) return `${refused[0]}: ${refused[1]}`;
  const measure = measureOf(budget);
  if (typeof measure === "string") return measure;
  const unit = measure.kind === "spend" ? "usd_cents" : "tokens";
  if (budget.unit !== undefined && budget.unit !== unit)
    return `A ${measure.kind === "spend" ? "spend" : "tokens"} budget is in ${unit}.`;
  const limit = budget.limit;
  if (limit === undefined) return "A telemetry budget needs a limit.";
  if (!Number.isSafeInteger(limit) || limit <= 0)
    return `A telemetry budget's limit is a whole number above 0, in ${unit}.`;
  const window = windowOf(budget);
  if (typeof window === "string") return window;
  const models = leversOf(budget);
  if (typeof models === "string") return models;
  return {
    measure,
    unit,
    source: "telemetry",
    label: "measured-spend",
    limit,
    ...window,
    models,
    effect: "deny",
  };
}
