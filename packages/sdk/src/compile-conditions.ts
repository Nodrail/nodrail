// Conditions in rule files that read a list (`op: in`, `contains` or
// `matches` with `list:`), and the level `op: matches` needs (engine 8).
import type { Compiling } from "./compile-runs.ts";
import type { Place } from "./positions.ts";
import { MATCHES_ENGINE_LEVEL, type ConditionEntry } from "./rules-file.ts";

/** As many patterns as one condition holds (the document's limit on a list value). */
const MAX_PATTERNS = 50;

/** `op: matches` is new in engine 8, so an older engine must refuse its file. */
export function matchesAllowed(at: Place, { state, collector }: Compiling) {
  if ((state.levels?.get(at.file) ?? 0) >= MATCHES_ENGINE_LEVEL) return true;
  collector.error(
    at,
    `op: matches needs required_engine_version: ${MATCHES_ENGINE_LEVEL} in this file, so older engines refuse it.`,
  );
  return false;
}

/** A condition on a list's items, as the evaluator reads it; none if it can't be. */
export function listCondition(
  entry: Extract<ConditionEntry, { list: string }>,
  { state, used, collector }: Compiling,
  at: Place,
): unknown[] {
  const list = state.lists.get(entry.list);
  used.lists.add(entry.list);
  if (!list) {
    collector.error(at, `Unknown list "${entry.list}".`);
    return [];
  }
  if (entry.op === "contains") {
    if (!list.items.length) {
      collector.error(
        at,
        `List "${entry.list}" is empty, so this rule would do nothing.`,
      );
      return [];
    }
    // Any of the items: one compiled rule per item, see anyOfVariants.
    return [{ field: entry.field, op: "contains", anyOf: list.items }];
  }
  if (entry.op === "matches") {
    // Any word against any pattern is one condition, so a list stays one rule.
    if (!list.items.length || list.items.length > MAX_PATTERNS) {
      collector.error(
        at,
        `List "${entry.list}" needs 1 to ${MAX_PATTERNS} patterns to match against.`,
      );
      return [];
    }
    return [{ field: entry.field, op: "matches", value: list.items }];
  }
  return [{ field: entry.field, op: "in", value: list.items }];
}
