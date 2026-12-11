// A gate requirement on a saved query (engine level 10): "the reviewer said
// ship for this issue in the last 7 days". The query is the same Read the
// team runs with `nodrail runs query`, over finished steps, so it reads
// receipts and is agent-reported. `per` binds one of its key filters to
// this run's value of that key. Only a lower bound on a measure is a
// requirement: a run the ledger lost can only make it unmet, never met.
// Pure: the reader that answers the query is the caller's.
import { z } from "zod";
import { KEY_NAME } from "./keys.ts";
import { QUERY_NAME } from "./query-entry.ts";
import { pinnedKey } from "./run-keys.ts";
import type { RunContext } from "./runs.ts";
import {
  parseMeasure,
  stepQuery,
  type QueryAnswer,
  type StepQuery,
} from "./step-query.ts";

/** Measures a gate can read: those every step adds to, here and in Cloud. */
export const GATE_MEASURES = ["count", "sum"] as const;

/** A query as a gate reads it: one row, of count or sums. */
export const gateQuery = stepQuery.refine(
  (query) =>
    query.group_by === undefined &&
    query.list === undefined &&
    query.measures.every((text) => {
      const measure = parseMeasure(text);
      return (
        measure !== null &&
        (GATE_MEASURES as readonly string[]).includes(measure.kind)
      );
    }),
  {
    message:
      "A gate reads one row of count or sum(<path>): no group_by, no list",
  },
);

/** The compiled requirement, as a version 4 or 5 document's gate carries it. */
export const queryNeed = z
  .object({
    /** The query's name, for the words a deny says. */
    query: z.string().regex(QUERY_NAME),
    /** The query itself, as declared: a document reads alone. */
    read: gateQuery,
    /** The key whose filter is this run's value of it. */
    per: z.string().regex(KEY_NAME).nullable(),
    /** At least this much of each measure. */
    min: z
      .record(z.string(), z.number().finite())
      .refine((min) => Object.keys(min).length >= 1, {
        message: "A query requirement needs at least one minimum",
      }),
    authority: z.literal("agent-reported"),
  })
  .strict()
  .refine(
    (need) =>
      Object.keys(need.min).every((m) => need.read.measures.includes(m)),
    {
      path: ["min"],
      message: "Each minimum names one of the query's measures",
    },
  )
  .refine(
    (need) => need.per === null || !(need.per in (need.read.keys ?? {})),
    {
      path: ["per"],
      message: "per binds a key the query doesn't already filter on",
    },
  );
export type QueryNeed = z.infer<typeof queryNeed>;

/**
 * Answers a step query over finished runs, as of `now`. Throws when a run
 * it must read can't be read: a hole in the history never meets a gate.
 */
export type HistoryReader = {
  answer(query: StepQuery, now: Date): QueryAnswer;
};

/** The query as this run reads it: `per` bound to the run's value. */
export function boundQuery(
  need: QueryNeed,
  run: RunContext | null,
): { query: StepQuery; value: string | null } | string {
  if (need.per === null) return { query: need.read, value: null };
  const value = run ? pinnedKey(run.events, need.per)?.value : undefined;
  if (!value)
    return `this run has no ${need.per}, so ${need.query} can't be read for one`;
  return {
    query: { ...need.read, keys: { ...need.read.keys, [need.per]: value } },
    value,
  };
}

/** The measure's value in the answer: no row is no step, so a count of 0. */
function measured(answer: QueryAnswer, measure: string): number | null {
  const row = answer.rows[0];
  if (!row) return measure === "count" ? 0 : null;
  const value = row.values[measure];
  return typeof value === "number" ? value : null;
}

const inspect = (need: QueryNeed, value: string | null) =>
  `nodrail runs query ${need.query}${need.per && value ? ` --key ${need.per}=${value}` : ""}`;

/** What would meet it: the steps the query counts, by the agent it reads. */
const remedy = (need: QueryNeed) =>
  need.read.agent
    ? `${need.read.agent} must finish a step the query counts`
    : "a step the query counts must finish";

/**
 * Why a query requirement is unmet, or null when it is met. The reason
 * names the query, the key and its value, what was measured against the
 * minimum, and the command that shows the steps it counted.
 */
export function queryShortfall(
  need: QueryNeed,
  run: RunContext | null,
  history: HistoryReader | null,
  now: Date,
): string | null {
  if (!run) return `there is no run, so ${need.query} can't be read for it`;
  if (!history) return `${need.query} can't be read here`;
  const bound = boundQuery(need, run);
  if (typeof bound === "string") return bound;
  let answer: QueryAnswer;
  try {
    answer = history.answer(bound.query, now);
  } catch (error) {
    return `${need.query} can't be read: ${(error as Error).message}`;
  }
  const about = `${need.query}${need.per ? ` for ${need.per} ${bound.value}` : ""}`;
  for (const [measure, least] of Object.entries(need.min)) {
    const got = measured(answer, measure);
    if (got !== null && got >= least) continue;
    return `${about} has ${measure} ${got ?? "with no value"} in the last ${need.read.since}, below ${least}; ${remedy(need)} (${inspect(need, bound.value)} shows them)`;
  }
  return null;
}

/** The requirement in words: only declared values. */
export const describeQueryNeed = (need: QueryNeed) =>
  `${need.query}${need.per ? ` per ${need.per}` : ""} with ${Object.entries(
    need.min,
  )
    .map(([measure, least]) => `${measure} at least ${least}`)
    .join(" and ")} (agent-reported)`;

/** Whether any gate of the document reads a saved query (engine level 10). */
export const readsQueries = (document: object) =>
  "gates" in document &&
  Array.isArray(document.gates) &&
  document.gates.some(
    (gate: { queries?: unknown[] }) => (gate.queries?.length ?? 0) > 0,
  );
