// What the control plane itself observes and can send out (J4): a job
// attempt that ended, a gate or budget that held a call, a run a person or
// loop guard stopped. Each is a fixed shape of facts the server already
// holds; a `notifications` entry with `source: { event: <type> }` filters it
// with `where`, picks what is sent with `fields`, and names the webhook it
// goes to. Nothing beyond the picked fields leaves, and only these facts
// are there to pick: never a brief, a call's input or a receipt's text.
// Pure: no Node modules, so the grammar stays bundleable.
import { JOB_OUTCOMES, JOB_TRIGGERS } from "../job-brief.ts";
import { EVENT_TYPES, type WhereDecl } from "./grammar.ts";
import type { Path, Report } from "./resolve.ts";
import type {
  CompiledCondition,
  PropertyType,
  ResolvedProperty,
  ResolvedShape,
} from "./types.ts";
import { matchWhere, valueAt } from "./validate.ts";
import { compileWhere, propertyAt, single } from "./where.ts";

export { EVENT_TYPES };
export type EventType = (typeof EVENT_TYPES)[number];

/** Where a job's attempt ran, as `jobs.<name>.runs_on` names it. */
const RUNNERS = ["local", "github-actions", "command"] as const;

const common = {
  optional: false,
  for: null,
  report: null,
  classification: null,
  role: null,
} as const;
const text = (max: number, optional = false): ResolvedProperty => ({
  ...common,
  optional,
  type: "string",
  min: 1,
  max,
});
const choice = (values: readonly string[]): ResolvedProperty => ({
  ...common,
  type: "enum",
  values: [...values],
});
const whole = (optional = false): ResolvedProperty => ({
  ...common,
  optional,
  type: "integer",
  min: null,
  max: null,
  unit: null,
});

/** The run's key, and its declared keys' values as the run shared them. */
const runFacts = { run: text(200, true) };

/** Each event's facts, before the run's declared keys are added. */
const FACTS: Record<EventType, Record<string, ResolvedProperty>> = {
  "job.attempt.finished": {
    job: text(63),
    trigger: choice(JOB_TRIGGERS),
    runner: choice(RUNNERS),
    attempt: whole(),
    outcome: choice(JOB_OUTCOMES),
    exit_code: whole(true),
    started_at: text(40, true),
    finished_at: text(40),
    github_repository: text(201, true),
    github_run_id: text(20, true),
    ...runFacts,
  },
  "gate.held": { gate: text(200), agent: text(63), ...runFacts },
  "budget.reached": { budget: text(200), agent: text(63), ...runFacts },
  "run.stopped": {
    by: choice(["person", "guard"]),
    guard: text(200, true),
    reason: text(500, true),
    agent: text(63, true),
    ...runFacts,
  },
};

/** What a field or condition may read: scalars, never a list or object. */
const SCALARS: PropertyType[] = ["string", "enum", "integer"];

/**
 * An event's shape: its facts, and `keys` with each declared key the
 * notification may read. Keys are the team's own (`keys:`), so their names
 * come from the declarations, never from here.
 */
export function eventShape(type: EventType, keys: string[]): ResolvedShape {
  const properties: Record<string, ResolvedProperty> = { ...FACTS[type] };
  if (keys.length)
    properties.keys = {
      ...common,
      optional: true,
      type: "object",
      properties: Object.fromEntries(
        [...keys].sort().map((key) => [key, text(200, true)]),
      ),
    };
  return { for: null, properties };
}

/** A notification on an event, as declared: what the server is given. */
export type EventNotification = {
  name: string;
  event: EventType;
  where?: WhereDecl;
  fields: string[];
  webhook: string;
};

/**
 * Checks an event notification's `where` and `fields` against the event's
 * shape: each path a scalar fact, each condition one that can hold. The
 * compiled conditions, or null after reporting each problem.
 */
export function compileEventNotification(
  note: Pick<EventNotification, "event" | "where" | "fields">,
  keys: string[],
  at: Path,
  report: Report,
): CompiledCondition[] | null {
  const scope = single(eventShape(note.event, keys));
  let ok = true;
  note.fields.forEach((path, index) => {
    const found = propertyAt(scope, path, [...at, "fields", index], report);
    if (!found) ok = false;
    else if (!SCALARS.includes(found.property.type)) {
      ok = false;
      report(
        "path-type",
        [...at, "fields", index],
        `${path} is a ${found.property.type}; a field is one value`,
      );
    }
  });
  const conditions = note.where
    ? compileWhere(note.where, scope, [...at, "where"], report)
    : [];
  return ok && conditions ? conditions : null;
}

/** The declared keys a notification's paths read: `keys.<name>`. */
export const keysRead = (note: Pick<EventNotification, "where" | "fields">) => [
  ...new Set(
    [...note.fields, ...Object.keys(note.where ?? {})]
      .filter((path) => path.startsWith("keys."))
      .map((path) => path.split(".")[1]!),
  ),
];

/** An event's facts, as the server observed them. */
export type EventFacts = Record<string, unknown> & {
  keys?: Record<string, string>;
};

/**
 * Whether the event matches, and if so its data: the picked fields only,
 * nested as their paths say. A field the event doesn't have is left out.
 */
export function eventData(
  note: Pick<EventNotification, "fields">,
  conditions: CompiledCondition[],
  facts: EventFacts,
): Record<string, unknown> | null {
  if (!matchWhere(conditions, facts)) return null;
  // Containers without a prototype, and no part that names one: a field
  // such as `__proto__.x` (the caller's input) can never reach Object's.
  const data = Object.create(null) as Record<string, unknown>;
  for (const path of note.fields) {
    const parts = path.split(".");
    if (parts.some((part) => UNSAFE_PARTS.has(part))) continue;
    const value = valueAt(facts, parts);
    if (value === undefined || value === null) continue;
    let here = data;
    for (const part of parts.slice(0, -1)) {
      if (!Object.hasOwn(here, part)) here[part] = Object.create(null);
      here = here[part] as Record<string, unknown>;
    }
    here[parts.at(-1)!] = value;
  }
  return data;
}

/** Path parts that would name an object's prototype rather than a field. */
const UNSAFE_PARTS = new Set(["__proto__", "constructor", "prototype"]);
