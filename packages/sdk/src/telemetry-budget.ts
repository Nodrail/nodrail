// Telemetry budgets (engine level 6, document version 5): limits on what the
// agents' own usage telemetry measured, in US cents or tokens, per run or per
// day, for a run, the environment or one person. The control plane counts
// them from the usage it received; the hook asks where they stand before a
// session, a subagent or a call starts, and denies further work once one is
// used up. A `models` lever denies starting subagents on an expensive model
// past a share of the budget. Pure: no clock, no network, no files.
import { z } from "zod";
import {
  dayWindowIssues,
  numericBudget,
  type NumericBudget,
} from "./accountable-document.ts";

/** The rule-file engine level telemetry budgets ask for. */
export const TELEMETRY_ENGINE_LEVEL = 6;

const key = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);
const name = z.string().trim().min(1).max(120);

/** The token types a host's telemetry reports, as usage points store them. */
export const TOKEN_TYPES = [
  "input",
  "output",
  "cacheRead",
  "cacheCreation",
] as const;
export type TokenType = (typeof TOKEN_TYPES)[number];

/**
 * A model name, or a glob of them where `*` stands for any run of
 * characters: `claude-opus-*`. Brackets are part of model names
 * (`claude-sonnet-4-5[1m]`), never a character class.
 */
export const modelGlob = z
  .string()
  .regex(/^[A-Za-z0-9._:/@[\]*-]{1,100}$/, "A model name or a glob with *");

/** Whether `model` is one `glob` names. */
export function modelMatches(glob: string, model: string) {
  const parts = glob.split("*").map((part) =>
    // Every other character stands for itself.
    part.replace(/[.+?^${}()|[\]\\/-]/g, "\\$&"),
  );
  return new RegExp(`^${parts.join(".*")}$`).test(model);
}

/**
 * Claude Code's model aliases, as an Agent call's `model` or an agent's
 * frontmatter names them, and the model families each can start: `opus`
 * is whichever `claude-opus-*` the host picks. `opusplan` plans on Opus and
 * works on Sonnet, so it is both. A `[1m]` suffix asks for the long context
 * of the same family.
 */
const MODEL_ALIASES = new Map<string, readonly string[]>([
  ["opus", ["opus"]],
  ["sonnet", ["sonnet"]],
  ["haiku", ["haiku"]],
  ["opusplan", ["opus", "sonnet"]],
]);

/**
 * Whether a lever's glob names the model a subagent being started declares.
 * A full model name is matched as it is. An alias matches when the glob
 * names any model of its family: it matches `claude-<family>-`, as
 * `claude-opus-*` and `*opus*` do, or it is that family's version or glob
 * (`claude-opus-4-*`, `claude-opus-4-5`), since the alias may stand for it.
 */
export function leverMatches(glob: string, declared: string) {
  const alias = /^([a-z]+)(\[1m\])?$/i.exec(declared);
  const families = alias
    ? MODEL_ALIASES.get(alias[1]!.toLowerCase())
    : undefined;
  if (!families || modelMatches(glob, declared))
    return modelMatches(glob, declared);
  return families.some((family) => {
    const prefix = `claude-${family}-`;
    return (
      modelMatches(glob, prefix) ||
      glob.split("*", 1)[0]!.toLowerCase().startsWith(prefix)
    );
  });
}

/** What a telemetry budget counts: measured spend, or measured tokens. */
export const telemetryMeasure = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("spend"), model: modelGlob.nullable() }).strict(),
  z
    .object({
      kind: z.literal("telemetry_tokens"),
      types: z
        .array(z.enum(TOKEN_TYPES))
        .min(1)
        .max(TOKEN_TYPES.length)
        .refine((types) => new Set(types).size === types.length, {
          message: "Each token type once",
        }),
      model: modelGlob.nullable(),
    })
    .strict(),
]);
export type TelemetryMeasure = z.infer<typeof telemetryMeasure>;

/**
 * The model lever: once a budget has used `atPercent` of its limit, starting
 * a subagent whose declared model matches `model` is denied.
 */
export const modelLever = z
  .object({
    model: modelGlob,
    atPercent: z.number().int().min(1).max(100),
  })
  .strict();
export type ModelLever = z.infer<typeof modelLever>;

/** Where a telemetry budget counts: a run's, the environment's or a person's. */
export const telemetryAcross = ["run", "environment", "person"] as const;
export type TelemetryAcross = (typeof telemetryAcross)[number];

/**
 * A telemetry budget (document version 5): a whole-number limit in US cents
 * (`spend`) or tokens, per run or per calendar day in an IANA time zone.
 * Measured by the agents' telemetry, a little behind: it stops further work
 * once used up and never caps a call. Only the control plane counts it.
 */
export const telemetryBudget = z
  .object({
    id: key,
    name,
    /** Telemetry measures the whole run, so a budget never names a step's agent. */
    agent: z.null(),
    measure: telemetryMeasure,
    unit: z.enum(["usd_cents", "tokens"]),
    source: z.literal("telemetry"),
    label: z.literal("measured-spend"),
    limit: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    per: z.enum(["run", "day"]),
    timezone: z.string().min(1).max(64).nullable(),
    across: z.enum(telemetryAcross),
    models: z.array(modelLever).max(20),
    effect: z.literal("deny"),
    /** Set only to go ahead unmeasured when the control plane can't answer. */
    unreachable: z.literal("allow").optional(),
  })
  .strict()
  .superRefine(dayWindowIssues)
  .refine(
    (b) => b.unit === (b.measure.kind === "spend" ? "usd_cents" : "tokens"),
    { path: ["unit"], message: "spend is in usd_cents, tokens in tokens" },
  );
export type TelemetryBudget = z.infer<typeof telemetryBudget>;

/** Any budget a version 5 document's `limits` carries. */
export const anyLimit = z.union([numericBudget, telemetryBudget]);
export type AnyLimit = NumericBudget | TelemetryBudget;

export const isTelemetryBudget = (limit: AnyLimit): limit is TelemetryBudget =>
  limit.source === "telemetry";

/** Where a telemetry budget stands, as the control plane answers it. */
export const telemetryStates = ["ok", "lever", "exhausted"] as const;
export type TelemetryState = (typeof telemetryStates)[number];

/** One budget's standing in `GET /api/v1/runtime/budgets/standing`. */
export const telemetryBudgetStanding = z.object({
  id: z.string().min(1).max(63),
  name: z.string().min(1).max(120),
  unit: z.enum(["usd_cents", "tokens"]),
  used: z.number().int().min(0),
  limit: z.number().int().positive(),
  state: z.enum(telemetryStates),
  window: z.object({
    per: z.enum(["run", "day"]),
    across: z.enum(telemetryAcross),
    endsAt: z.iso.datetime({ offset: true }).nullable(),
  }),
  measuredThrough: z.iso.datetime({ offset: true }).nullable(),
  lever: modelLever.optional(),
  /**
   * A spend budget's measured tokens whose cost is unknown (a model with no
   * known price). The budget can't count them, so it holds: its state is
   * `exhausted`, and this says why.
   */
  unpricedTokens: z.number().int().positive().optional(),
});
export type TelemetryBudgetStanding = z.infer<typeof telemetryBudgetStanding>;
export const telemetryStanding = z.object({
  budgets: z.array(telemetryBudgetStanding).max(50),
});
export type TelemetryStanding = z.infer<typeof telemetryStanding>;

/** Whole cents as dollars: 2013 → $20.13. */
export const dollars = (cents: number) =>
  `$${Math.floor(cents / 100).toLocaleString("en-US")}.${String(cents % 100).padStart(2, "0")}`;

/** An amount in a budget's unit, as a person reads it. */
export function amountText(
  unit: TelemetryBudgetStanding["unit"],
  amount: number,
) {
  return unit === "usd_cents"
    ? dollars(amount)
    : `${amount.toLocaleString("en-US")} tokens`;
}

/** The window a standing counts, in words: "this run", "today". */
function windowWords(standing: TelemetryBudgetStanding) {
  const where =
    standing.window.across === "person"
      ? " for this person"
      : standing.window.across === "environment" &&
          standing.window.per === "day"
        ? " in this environment"
        : "";
  return standing.window.per === "run" ? `this run${where}` : `today${where}`;
}

/**
 * Why further work is denied once a budget is used up. Telemetry arrives a
 * little after the requests it measures, so the reason says so.
 */
export function exhaustedReason(standing: TelemetryBudgetStanding) {
  const { id, unit, used, limit, window, unpricedTokens } = standing;
  const after =
    window.per === "run"
      ? "Further work in this run is denied."
      : `Further work is denied until the window resets${window.endsAt ? ` at ${window.endsAt}` : ""}.`;
  if (unpricedTokens)
    return `Nodrail: budget ${id} can't count ${amountText("tokens", unpricedTokens)} ${windowWords(standing)} from a model with no known price, so it can't tell what was spent (${amountText(unit, used)} of ${amountText(unit, limit)} priced). ${after}`;
  return `Nodrail: budget ${id} used ${amountText(unit, used)} of ${amountText(unit, limit)} ${windowWords(standing)} (measured by telemetry, about a minute behind). ${after}`;
}

/** Why a subagent on a lever's model is denied. */
export const leverReason = (id: string, lever: ModelLever) =>
  `Nodrail: budget ${id} is past ${lever.atPercent} %: subagents on ${lever.model} are denied; start it on another model.`;

/** Why a call a telemetry budget covers is denied with no control plane. */
export const unconnectedReason = (id: string) =>
  `Nodrail: budget ${id} is measured by telemetry: telemetry budgets are enforced only on a control-plane-managed connection.`;

/** Why work is denied when the control plane can't say where budgets stand. */
export const UNKNOWN_STANDING =
  "Nodrail: the control plane could not say where this run's telemetry budgets stand, so this action is blocked. Retry once it is reachable.";

/**
 * The refusal a standing makes for what is starting, or null. A used-up
 * budget denies everything; a lever denies only starting a subagent whose
 * declared `model` (null for anything else) its glob matches, past its share.
 */
export function standingRefusal(
  standing: TelemetryStanding,
  { model }: { model: string | null },
): string | null {
  return standingDenial(standing, { model })?.reason ?? null;
}

/** The refusal a standing makes, with the budget that made it. */
export function standingDenial(
  standing: TelemetryStanding,
  { model }: { model: string | null },
): { reason: string; budget: string } | null {
  const exhausted = standing.budgets.find(({ state }) => state === "exhausted");
  if (exhausted)
    return { reason: exhaustedReason(exhausted), budget: exhausted.id };
  if (!model) return null;
  const lever = standing.budgets.find(
    (budget) =>
      budget.state === "lever" &&
      budget.lever &&
      leverMatches(budget.lever.model, model),
  );
  return lever?.lever
    ? { reason: leverReason(lever.id, lever.lever), budget: lever.id }
    : null;
}

/** Whether a declared model can ever match a lever: `inherit` and none never do. */
export const leverModel = (model: string | null | undefined) =>
  model && model !== "inherit" && modelGlob.safeParse(model).success
    ? model
    : null;
