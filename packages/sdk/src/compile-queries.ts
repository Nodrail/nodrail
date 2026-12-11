// Engine version 10: a gate's requirements on saved queries, each resolved
// against a `queries` entry and inlined into the gate, so the document
// reads alone. Every problem is reported at its own file and line.
import type { Compiling } from "./compile-runs.ts";
import { KEY_REFERENCE } from "./keys.ts";
import { pick, type Path, type Place } from "./positions.ts";
import { QUERY_ENGINE_LEVEL } from "./query-entry.ts";
import {
  gateQuery,
  readsQueries,
  type QueryNeed,
} from "./query-requirement.ts";
import type { Located } from "./rules-file.ts";
import type { GateFields, RequirementEntry } from "./run-entries.ts";

const tooLow = (what: string) =>
  `${what} need required_engine_version: ${QUERY_ENGINE_LEVEL} in this file, so older engines refuse it.`;

/** The engine level a file asks for; 0 when it asks for none. */
export const levelOf = (compiling: Compiling, file: string) =>
  compiling.state.levels?.get(file) ?? 0;

/** `{ count: { min: 1 } }` as minimums by measure, or why it isn't one. */
function minimums(
  where: Record<string, unknown> | undefined,
  measures: string[],
): { min: Record<string, number> } | { problem: string; path: Path } {
  if (where === undefined)
    return measures.includes("count")
      ? { min: { count: 1 } }
      : {
          problem:
            "Say what the query must reach: where: { <measure>: { min: <n> } }.",
          path: [],
        };
  const found: Record<string, number> = {};
  for (const [measure, bound] of Object.entries(where)) {
    if (!measures.includes(measure))
      return {
        problem: `${measure} isn't one of the query's measures (${measures.join(", ")}).`,
        path: ["where", measure],
      };
    const min = (bound as { min?: unknown } | null)?.min;
    const keys = typeof bound === "object" && bound ? Object.keys(bound) : [];
    if (
      typeof min !== "number" ||
      !Number.isFinite(min) ||
      keys.some((key) => key !== "min")
    )
      return {
        problem: `A gate reads a lower bound only: ${measure}: { min: <n> }. A run this machine's ledger lost could only lower a measure, so an upper bound could open the gate.`,
        path: ["where", measure],
      };
    found[measure] = min;
  }
  if (!Object.keys(found).length)
    return { problem: "where names no measure.", path: ["where"] };
  return { min: found };
}

/** What a receipt requirement has and a query requirement can't. */
function refuseReceiptFields(
  need: RequirementEntry,
  { collector }: Compiling,
  at: (path: Path) => Place,
) {
  if (need.authority !== undefined && need.authority !== "agent-reported")
    collector.error(
      at(["authority"]),
      "A query reads receipts, which are agent-reported; a query requirement can't ask for more.",
    );
  if (need.subject !== undefined)
    collector.error(
      at(["subject"]),
      "A query requirement has no subject; its window is the query's since.",
    );
}

/** The declared key `per` binds, null without one, undefined when it can't. */
function perKey(
  need: RequirementEntry & { query: string },
  filtered: Record<string, string> | undefined,
  { state, collector }: Compiling,
  at: (path: Path) => Place,
): string | null | undefined {
  if (need.per === undefined) return null;
  const name = KEY_REFERENCE.exec(need.per)?.[1] ?? null;
  const keys = state.contracts?.contracts.keys ?? {};
  const problem =
    name === null
      ? "per is key.<name>, a declared key."
      : !Object.hasOwn(keys, name)
        ? `No key named ${name} is declared.`
        : filtered && Object.hasOwn(filtered, name)
          ? `Query ${need.query} already filters on ${name}; per binds a key it doesn't.`
          : null;
  if (problem === null) return name;
  collector.error(at(["per"]), problem);
  return undefined;
}

/** One requirement on a query, compiled, or null with its problems said. */
function compileNeed(
  need: RequirementEntry & { query: string },
  compiling: Compiling,
  at: (path: Path) => Place,
): QueryNeed | null {
  const { collector } = compiling;
  const declared = compiling.state.queries?.get(need.query);
  if (!declared) {
    collector.error(
      at(["query"]),
      `No query named ${need.query}: declare it under queries in nodrail.yaml.`,
    );
    return null;
  }
  refuseReceiptFields(need, compiling, at);
  const parsed = gateQuery.safeParse(declared.query);
  if (!parsed.success) {
    collector.error(
      declared,
      `Query ${need.query}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "query"}: ${issue.message}`).join("; ")}`,
    );
    return null;
  }
  const per = perKey(need, parsed.data.keys, compiling, at);
  if (per === undefined) return null;
  const bounds = minimums(need.where, parsed.data.measures);
  if ("problem" in bounds) {
    collector.error(at(bounds.path), bounds.problem);
    return null;
  }
  return {
    query: need.query,
    read: parsed.data,
    per,
    min: bounds.min,
    authority: "agent-reported",
  };
}

/** Each gate's requirements on queries, compiled, by gate name; null when one failed. */
export function compileQueryNeeds(compiling: Compiling) {
  const needs = new Map<string, QueryNeed[] | null>();
  for (const place of compiling.state.queries?.values() ?? [])
    if (levelOf(compiling, place.file) < QUERY_ENGINE_LEVEL)
      compiling.collector.error(place, tooLow("Saved queries"));
  for (const [name, gate] of compiling.state.gates) {
    const asked = (gate.requires ?? []).filter((need) => need.query).length;
    const found = queryNeedsOf(gate, compiling);
    // One that failed is said already; the gate is left out, not weakened.
    if (found.length < asked) needs.set(name, null);
    else if (found.length) needs.set(name, found);
  }
  return needs;
}

function queryNeedsOf(
  gate: Located<GateFields & { gate: string }>,
  compiling: Compiling,
) {
  return (gate.requires ?? []).flatMap((need, index) => {
    if (need.query === undefined) return [];
    const at = (path: Path) =>
      pick(gate, [
        ["requires", index, ...path],
        ["requires", index],
      ]);
    if (levelOf(compiling, gate.file) < QUERY_ENGINE_LEVEL) {
      compiling.collector.error(at([]), tooLow("Requirements on a query"));
      return [];
    }
    const compiled = compileNeed(
      need as RequirementEntry & { query: string },
      compiling,
      at,
    );
    return compiled ? [compiled] : [];
  });
}

/**
 * Engine version 10's requirements on queries live in a version 4 gate,
 * which reads receipt requirements as a document with contracts does: with
 * no contracts declared, each gets their defaults.
 */
export function queryGates(gates: unknown[], contracts: boolean) {
  if (contracts || !gates.some((gate) => readsQueries({ gates: [gate] })))
    return gates;
  return gates.map((gate) => {
    const { requires, ...rest } = gate as { requires: object[] };
    return {
      ...rest,
      requires: requires.map((need) => ({
        where: [],
        authority: "agent-reported",
        subject: null,
        contract: null,
        ...need,
      })),
    };
  });
}

export { readsQueries };
