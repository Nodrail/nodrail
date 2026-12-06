import {
  KEY_NAME,
  KEY_REFERENCE,
  KEY_VALUE,
  keyReferenced,
} from "@nodrail/sdk";
import { z } from "zod";

// Declared keys in reads: a filter by value (`key.<name>=<value>` in a
// query, gathered into `keys`), and a grouping by a key (`by=key.<name>`).
// Nothing is built in: the names are what the environment's policy
// declares `share: cloud`, and only those values ever reach the server.

/** A grouping by a declared key: `key.<name>`. */
export type KeyBreakdown = `key.${string}`;

/** `by=key.<name>`, checked as the SDK checks a key's name. */
export const keyBreakdown = z
  .string()
  .regex(KEY_REFERENCE)
  .describe(
    "key.<name>: a key the policy declares share: cloud",
  ) as unknown as z.ZodType<KeyBreakdown, string>;

/** The key a grouping names, or null for a built-in one. */
export const breakdownKey = (by: string): string | null => keyReferenced(by);

/** The grouping a key name is read by. */
export const byKey = (name: string): KeyBreakdown => `key.${name}`;

/** At most this many `key.<name>` filters in one read. */
export const MAX_KEY_FILTERS = 4;

/** Values of declared keys a read narrows to, by name: `{issue: "ENG-123"}`. */
export const keyFilters = z
  .record(z.string().regex(KEY_NAME), z.string().regex(KEY_VALUE))
  .refine(
    (keys) => Object.keys(keys).length <= MAX_KEY_FILTERS,
    `At most ${MAX_KEY_FILTERS} key filters`,
  )
  .describe(
    "Sent as key.<name>=<value> (key.issue=ENG-123): only runs with each value",
  );
export type KeyFilters = z.infer<typeof keyFilters>;

/** Whether a run's keys have every value a filter asks for. */
export const hasKeys = (
  keys: Record<string, string>,
  filter: KeyFilters | undefined,
) =>
  Object.entries(filter ?? {}).every(([name, value]) => keys[name] === value);

/**
 * A query's `key.<name>` parameters, gathered into `keys`; the rest as it
 * is. A name a key can't have is refused by the schema, as `keys` would be.
 */
export function gatherKeyFilters(params: Record<string, string | string[]>) {
  const rest: Record<string, unknown> = {};
  const keys: Record<string, string | string[]> = {};
  for (const [param, value] of Object.entries(params))
    if (param.startsWith("key.")) keys[param.slice("key.".length)] = value;
    else rest[param] = value;
  if ("keys" in rest) rest.keys = "";
  return Object.keys(keys).length ? { ...rest, keys } : rest;
}
