// Compiling loop guards (engine version 6), and the version 5 document a
// file that uses them compiles to. Reading the entries is in rules-file.ts.
import type { Compiled, Compiling } from "./compile-runs.ts";
import { GUARD_COUNT, GUARD_ENGINE_LEVEL } from "./loop-guard.ts";
import { agentName } from "./names.ts";
import { pick, type Place } from "./positions.ts";
import type { GuardFields } from "./run-entries.ts";
import type { Located } from "./rules-file.ts";

const KEY = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const TOOL = /^[a-z0-9_-]{1,64}$/;
const OPERATION = /^[a-z0-9_.-]{1,128}$/;
const THEN = ["deny", "stop_run"] as const;

type Guard = Located<GuardFields & { guard: string }>;
type Problem = { problem: string; at: Place };

/** What the guard counts and how many in a row it allows, or why not. */
function countOf(
  name: string,
  guard: Guard,
): Problem | { kind: "repeats" | "failures"; count: number } {
  const set = (["repeats", "failures"] as const).filter(
    (field) => guard[field] !== undefined,
  );
  if (set.length !== 1)
    return {
      problem: `Guard "${name}" sets one of repeats or failures.`,
      at: pick(guard, set.length ? [[set[1]!]] : [], "key"),
    };
  const [kind] = set as ["repeats" | "failures"];
  const count = guard[kind]!;
  if (
    !Number.isInteger(count) ||
    count < GUARD_COUNT.min ||
    count > GUARD_COUNT.max
  )
    return {
      problem: `Guard "${name}": ${kind} is a whole number from ${GUARD_COUNT.min} to ${GUARD_COUNT.max}.`,
      at: pick(guard, [[kind]]),
    };
  return { kind, count };
}

/** The guard's other fields, or the first that is wrong and where. */
function fieldsOf(
  name: string,
  guard: Guard,
):
  | Problem
  | {
      tool: string | null;
      operation: string | null;
      agent: string | null;
      then: (typeof THEN)[number];
    } {
  const wrong = (field: string, message: string): Problem => ({
    problem: `Guard "${name}": ${message}`,
    at: pick(guard, [[field]]),
  });
  if (guard.tool !== undefined && !TOOL.test(guard.tool))
    return wrong("tool", "tool is a tool key, such as shell or files.");
  if (guard.operation !== undefined && !OPERATION.test(guard.operation))
    return wrong(
      "operation",
      "operation is an operation key, such as command.run.",
    );
  const then = guard.then ?? "deny";
  if (!(THEN as readonly string[]).includes(then))
    return wrong("then", "then is deny or stop_run.");
  return {
    tool: guard.tool ?? null,
    operation: guard.operation ?? null,
    agent: guard.step_agent ? agentName(guard.step_agent) : null,
    // oxlint-disable-next-line unicorn/no-thenable -- the roadmap fixes the field as `then: "deny" | "stop_run"`, a string, never a function
    then: then as (typeof THEN)[number],
  };
}

function compileGuard(
  name: string,
  guard: Guard,
  compiling: Compiling,
  slug: (text: string) => string,
): Compiled | null {
  const { collector } = compiling;
  if ((compiling.state.levels?.get(guard.file) ?? 0) < GUARD_ENGINE_LEVEL) {
    collector.error(
      guard,
      `Guard "${name}": loop guards need required_engine_version: ${GUARD_ENGINE_LEVEL} in this file, so older engines refuse it.`,
    );
    return null;
  }
  const counted = countOf(name, guard);
  if ("problem" in counted) {
    collector.error(counted.at, counted.problem);
    return null;
  }
  const fields = fieldsOf(name, guard);
  if ("problem" in fields) {
    collector.error(fields.at, fields.problem);
    return null;
  }
  const id = guard.id ?? slug(name).slice(0, 63);
  if (!KEY.test(id)) {
    collector.error(
      pick(guard, [["id"]]),
      `Guard "${name}": id uses lowercase letters, digits, _ and -.`,
    );
    return null;
  }
  const shown = guard.title ?? name;
  return {
    output: {
      id,
      name: shown,
      kind: counted.kind,
      count: counted.count,
      ...fields,
    },
    compiled: {
      id,
      name: shown,
      description: guard.desc ?? null,
      tags: [],
      source: { file: guard.file, line: guard.line },
    },
    entry: guard,
  };
}

/** Every guard that is on, compiled; problems are reported where they are. */
export function compileGuards(
  compiling: Compiling,
  slug: (text: string) => string,
) {
  return [...compiling.state.guards].flatMap(([name, guard]) =>
    guard.enabled === false
      ? []
      : (compileGuard(name, guard, compiling, slug) ?? []),
  );
}

type Document = Record<string, unknown> & { version: number };

/**
 * A gate requirement as version 3 and later read one: an agent with no
 * declared receipt, whose receipt is read as before, unless the document
 * already says more.
 */
function contracted(gate: Record<string, unknown>) {
  const requires = gate.requires as Record<string, unknown>[];
  return {
    ...gate,
    requires: requires.map((requirement) => ({
      contract: null,
      where: [],
      authority: "agent-reported",
      subject: null,
      ...requirement,
    })),
  };
}

/**
 * The document version 5 needs when a file uses its syntax: everything the
 * version 1 to 4 document said, as version 4 says it, plus the new arrays.
 * Without any of them, and not already version 5, the document is returned
 * as it was, byte for byte.
 */
export function coordinatedOf(
  document: Document,
  added: { guards: unknown[]; run_limits: unknown[]; path_locks: unknown[] },
): Document {
  // Telemetry budgets already make the document version 5; it gains the
  // other arrays, empty or not.
  if (document.version !== 5 && !Object.values(added).some((i) => i.length))
    return document;
  const gates = (document.gates as Record<string, unknown>[] | undefined) ?? [];
  return {
    rules: document.rules,
    gates: document.version >= 3 ? gates : gates.map(contracted),
    budgets: document.budgets ?? [],
    limits: document.limits ?? [],
    receipts: document.receipts ?? {},
    ...(document.briefs ? { briefs: document.briefs } : {}),
    ...(document.inputs ? { inputs: document.inputs } : {}),
    ...(document.keys ? { keys: document.keys } : {}),
    evidence: document.evidence ?? {},
    version: 5,
    ...added,
  };
}
