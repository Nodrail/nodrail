// A rule file's `queries` entry (engine level 10): saved step queries a
// gate requirement can name with `query:`. `nodrail plan` writes one with
// the queries nodrail.yaml declares that a gate names, and only those, so a
// project that saves queries only to read them keeps its engine level.
import { z } from "zod";
import { pick, type Place, type Where } from "./positions.ts";

/** The rule-file engine level that reads gates on saved queries. */
export const QUERY_ENGINE_LEVEL = 10;

export const QUERY_NAME = /^[a-z][a-z0-9_-]{0,62}$/;

/** Each query is checked as a step query when a gate reads it. */
export const queriesItem = z.strictObject({
  queries: z
    .record(z.string().regex(QUERY_NAME), z.unknown())
    .refine((queries) => Object.keys(queries).length <= 50, {
      message: "At most 50 queries",
    }),
});
export type QueriesEntry = z.infer<typeof queriesItem>["queries"];

export type DeclaredQuery = Place & { query: unknown };

/** Each query declared once, whichever file declares it. */
export function addQueries(
  queries: QueriesEntry,
  here: Place & { locate: Where },
  store: Map<string, DeclaredQuery>,
  collector: { error(at: Place, message: string): void },
) {
  for (const [name, query] of Object.entries(queries)) {
    const at = pick(here, [["queries", name]], "key");
    const earlier = store.get(name);
    if (earlier)
      collector.error(
        at,
        `The query ${name} is already declared at ${earlier.file}:${earlier.line}; declare it once.`,
      );
    else store.set(name, { query, ...at });
  }
}
