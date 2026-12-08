import "server-only";
import {
  isTelemetryBudget,
  type ModelLever,
  type NumericBudget,
  type TelemetryBudget,
} from "@nodrail/sdk";
import { dayWindow } from "@nodrail/sdk/budgets";
import type { EntityManager } from "typeorm";
import { z } from "zod";
import type { TelemetryBudgetStandingDto } from "@/contracts/v1/telemetry-budgets";
import { parseRows } from "@/server/db/context";
import type { RunPolicy } from "@/server/modules/runs/history";
import { effectiveUsage } from "@/server/modules/usage/effective";

// What a telemetry budget has used: the measured usage it counts, summed
// through effectiveUsage() so nothing is counted twice, in whole US cents
// or tokens. Telemetry budgets keep no reservations; their windows only say
// where they count. Shared by the hook's standing and the console.

/** A version's numeric budgets: what its ledgers count. */
export const numericLimits = (policy: RunPolicy | null): NumericBudget[] =>
  (policy?.limits ?? []).filter(
    (limit): limit is NumericBudget => !isTelemetryBudget(limit),
  );

/** A version's telemetry budgets, and the id each was declared with. */
export function telemetryLimits(policy: RunPolicy | null) {
  return (policy?.limits ?? []).filter(isTelemetryBudget).map((budget) => ({
    budget,
    declared: policy?.limitKeys?.[budget.id] ?? budget.id,
  }));
}

/** A model glob as a LIKE pattern: `*` is any run; `%`, `_` and `\` are themselves. */
export const likePattern = (glob: string) =>
  glob.replace(/[\\%_]/g, "\\$&").replace(/\*/g, "%");

/** Which measured usage a window counts, besides the budget's own measure. */
export type UsageFilter = {
  workspaceId: string;
  environmentId: string;
  /** A run's key hash: per run, or `across: run`. */
  runRef?: string | null;
  /** `across: run`: this installation's run only. */
  installationId?: string | null;
  /** `across: person`. */
  userId?: string | null;
  /** `per: day`: usage whose window ended inside it. */
  day?: { start: Date; end: Date } | null;
  /** The console: only these runs, by key hash. */
  runRefs?: string[];
};

/** How a person's window names a machine acting for nobody: `installation:<id>`. */
export const MACHINE_KEY = "installation:";

/**
 * The counted window's grouping, for the console: none, by run key hash, by
 * installation and run (`across: run`), by person, or by person and run.
 */
export type UsageGroup =
  "none" | "run" | "installation-run" | "person" | "person-run";

/**
 * Who a person's window is: the person, or, for usage from a machine that
 * acts for nobody, that machine, which the hook counts as itself.
 */
const PERSON_KEY = `coalesce(p.user_id::text, '${MACHINE_KEY}' || p.installation_id::text)`;

const GROUP_KEYS: Record<UsageGroup, string> = {
  none: "NULL::text",
  run: "p.run_ref",
  "installation-run": "p.installation_id::text || '/' || p.run_ref",
  person: PERSON_KEY,
  "person-run": `${PERSON_KEY} || '/' || p.run_ref`,
};

const totalsRow = z.object({
  key: z.string().nullable(),
  used: z.string(),
  unpriced: z.string(),
  through: z.date().nullable(),
});

/** Whole minor units as a number; past what JavaScript holds exactly, the most it does. */
const whole = (text: string) => {
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : Number.MAX_SAFE_INTEGER;
};

/**
 * What a telemetry budget has used in the window `filter` describes, by
 * `group`: spend in whole US cents (rounded down, so a budget is used up
 * only once its limit is reached) or tokens of its types, on its model.
 * A spend budget also says how many tokens it measured whose request has no
 * cost at all, which it can't count: `unpriced`, 0 for a token budget. Only
 * tokens ingest marked `unpriced` (a model without a known price) count;
 * Codex's `unpriced_historic` rows, kept before estimates, never do.
 */
export async function measuredUsage(
  manager: EntityManager,
  budget: TelemetryBudget,
  filter: UsageFilter,
  group: UsageGroup = "none",
): Promise<
  { key: string | null; used: number; unpriced: number; through: Date | null }[]
> {
  const params: unknown[] = [filter.workspaceId, filter.environmentId];
  const at = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  const where = ["p.workspace_id = $1", "p.environment_id = $2"];
  if (filter.runRef) where.push(`p.run_ref = ${at(filter.runRef)}`);
  if (filter.installationId)
    where.push(`p.installation_id = ${at(filter.installationId)}::uuid`);
  if (filter.userId) where.push(`p.user_id = ${at(filter.userId)}::uuid`);
  if (filter.runRefs)
    where.push(`p.run_ref = ANY(${at(filter.runRefs)}::text[])`);
  if (filter.day)
    where.push(
      `p.window_end >= ${at(filter.day.start)} AND p.window_end < ${at(filter.day.end)}`,
    );
  const { measure } = budget;
  if (measure.model)
    where.push(`p.model LIKE ${at(likePattern(measure.model))}`);
  if (measure.kind === "spend")
    where.push("(p.cost_usd IS NOT NULL OR p.cost_source = 'unpriced')");
  else where.push(`p.token_type = ANY(${at(measure.types)}::text[])`);
  const sum =
    measure.kind === "spend" ? "floor(sum(p.cost_usd) * 100)" : "sum(p.tokens)";
  const unpriced =
    measure.kind === "spend"
      ? "sum(p.tokens) FILTER (WHERE p.cost_source = 'unpriced')"
      : "0";
  const key = GROUP_KEYS[group];
  const rows = parseRows(
    totalsRow,
    await manager.query(
      `WITH effective AS (${effectiveUsage(where.join(" AND "))})
       SELECT ${key} AS key, COALESCE(${sum}, 0)::text AS used,
              COALESCE(${unpriced}, 0)::text AS unpriced,
              max(p.window_end) AS through
       FROM effective p
       ${group === "none" ? "" : `WHERE ${key} IS NOT NULL GROUP BY 1`}`,
      params,
    ),
  );
  return rows.map((row) => ({
    key: row.key,
    used: whole(row.used),
    unpriced: whole(row.unpriced),
    through: row.through,
  }));
}

/** The calendar day a `per: day` budget counts in now, or null for a run. */
export const dayOf = (budget: TelemetryBudget, now: Date) =>
  budget.per === "day" && budget.timezone
    ? dayWindow(now, budget.timezone)
    : null;

/**
 * Where a budget stands at `used`: used up at its limit, past the share of
 * a lever that `applies` (the hook: one whose glob names the declared
 * model of a subagent being started; the console: any), or ok. A spend
 * budget whose window has `unpriced` tokens can't say what they cost, so
 * it holds, as unknown usage does elsewhere: it stands as used up, and
 * the standing says why (`unpricedTokens`).
 */
export function stateOf(
  budget: TelemetryBudget,
  used: number,
  applies: (lever: ModelLever) => boolean,
  unpriced = 0,
) {
  if (used >= budget.limit || (budget.unit === "usd_cents" && unpriced > 0))
    return { state: "exhausted" as const };
  const lever = budget.models.find(
    (each) => used * 100 >= budget.limit * each.atPercent && applies(each),
  );
  return lever ? { state: "lever" as const, lever } : { state: "ok" as const };
}

/**
 * Where a budget counts one run's usage: the run itself (`across: run`, on
 * its own installation, as runs read it), the person it acts for (a machine
 * acting for nobody counts as itself), or the environment; per run, that
 * run only; per day, today's calendar day. `counts` is false when nothing
 * can count (a run's budget with no run). The hook's standing and a run's
 * page read the same window.
 */
export function usageWindow(
  budget: TelemetryBudget,
  who: {
    workspaceId: string;
    environmentId: string;
    installationId: string;
    runRef: string | null;
    person: string | null;
    now: Date;
  },
) {
  const { runRef, person } = who;
  const day = dayOf(budget, who.now);
  const byPerson = budget.across === "person" && person !== null;
  const byMachine =
    budget.across === "run" || (budget.across === "person" && !person);
  const filter: UsageFilter = {
    workspaceId: who.workspaceId,
    environmentId: who.environmentId,
    day,
    runRef: budget.per === "run" || budget.across === "run" ? runRef : null,
    installationId: byMachine ? who.installationId : null,
    userId: byPerson ? person : null,
  };
  const counts =
    runRef !== null || (budget.per === "day" && budget.across !== "run");
  return { filter, counts, day };
}

/** A telemetry budget's standing as the API and the console show it. */
export function standingDto(
  { budget, declared }: { budget: TelemetryBudget; declared: string },
  {
    used,
    unpriced = 0,
    through,
    day,
  }: {
    used: number;
    unpriced?: number;
    through: Date | null;
    day: { end: Date } | null;
  },
  judged: ReturnType<typeof stateOf>,
): TelemetryBudgetStandingDto {
  return {
    id: declared,
    name: budget.name,
    unit: budget.unit,
    used,
    limit: budget.limit,
    state: judged.state,
    window: {
      per: budget.per,
      across: budget.across,
      endsAt: day?.end.toISOString() ?? null,
    },
    measuredThrough: through?.toISOString() ?? null,
    ...(judged.state === "lever" ? { lever: judged.lever } : {}),
    ...(budget.unit === "usd_cents" && unpriced > 0
      ? { unpricedTokens: unpriced }
      : {}),
  };
}
