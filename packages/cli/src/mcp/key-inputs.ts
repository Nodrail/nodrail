// How MCP tools take declared keys: a filter by value, and `key.<name>` as a
// grouping. Nothing is built in: the names are the project's own.
import { KEY_NAME, KEY_REFERENCE, KEY_VALUE } from "@nodrail/sdk";
import { z } from "zod";

/** Values of declared keys a read narrows to, such as `{ issue: "ENG-123" }`. */
export const keyFilter = z
  .record(z.string().regex(KEY_NAME), z.string().regex(KEY_VALUE))
  .refine((keys) => Object.keys(keys).length <= 4, "At most 4 keys")
  .optional()
  .describe(
    "Values of the project's declared keys (keys: in nodrail.yaml), by name, such as { issue: ENG-123 }",
  );

/** A grouping: one of a read's own, or `key.<name>` for a declared key. */
export const grouping = <T extends [string, ...string[]]>(builtIn: T) =>
  z
    .union([z.enum(builtIn), z.string().regex(KEY_REFERENCE)])
    .describe(
      `${builtIn.join(", ")}, or key.<name> for one of the project's declared keys`,
    );

/** The filter as the API takes it: `key.<name>=value`. */
export const keyQuery = (keys: Record<string, string> | undefined) =>
  Object.fromEntries(
    Object.entries(keys ?? {}).map(([name, value]) => [`key.${name}`, value]),
  );
