// The saved queries nodrail.yaml declares that a gate reads (engine level
// 10), carried to the hook in a generated rule-file entry.
import { QUERY_ENGINE_LEVEL } from "@nodrail/sdk/yaml";
import { parse, stringify } from "yaml";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The generated entry that carries the saved queries gates read. */
export const QUERIES_SOURCE = "nodrail.yaml (queries)";

/** The names a gate's `requires[].query` reads in a rule file, and those it declares. */
function queriesIn(text: string) {
  const named = new Set<string>();
  const declared = new Set<string>();
  let items: unknown;
  try {
    items = parse(text);
  } catch {
    return { named, declared };
  }
  if (!Array.isArray(items)) return { named, declared };
  for (const item of items) {
    if (!isRecord(item)) continue;
    if (isRecord(item.queries))
      for (const name of Object.keys(item.queries)) declared.add(name);
    if (typeof item.gate !== "string" || !Array.isArray(item.requires))
      continue;
    for (const need of item.requires)
      if (isRecord(need) && typeof need.query === "string")
        named.add(need.query);
  }
  return { named, declared };
}

/**
 * A `queries` entry with the saved queries nodrail.yaml declares that a
 * gate in the rule files names, or null when none does: a project that
 * saves queries only to read them keeps its engine level. A query a rule
 * file declares itself is left to it.
 */
export function queriesSource(
  manifest: string,
  sources: readonly { text: string }[],
): { name: string; text: string } | null {
  let declared: Record<string, unknown>;
  try {
    const raw = (parse(manifest) as { queries?: unknown } | null)?.queries;
    declared = isRecord(raw) ? raw : {};
  } catch {
    return null;
  }
  const named = new Set<string>();
  const own = new Set<string>();
  for (const source of sources) {
    const found = queriesIn(source.text);
    for (const name of found.named) named.add(name);
    for (const name of found.declared) own.add(name);
  }
  const queries = Object.fromEntries(
    [...named]
      .filter((name) => Object.hasOwn(declared, name) && !own.has(name))
      .sort()
      .map((name) => [name, declared[name]]),
  );
  if (!Object.keys(queries).length) return null;
  const entry = [{ required_engine_version: QUERY_ENGINE_LEVEL }, { queries }];
  return {
    name: QUERIES_SOURCE,
    text: `# The saved queries from nodrail.yaml that a gate reads.
${stringify(entry, { lineWidth: 0 })}`,
  };
}
