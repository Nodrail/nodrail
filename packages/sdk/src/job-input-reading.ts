// What a job's input read, as the brief and the attempt's provenance hold
// it (job-inputs.ts declares inputs): rendered as untrusted text, and,
// for a job that runs elsewhere, with only what may leave the machine.
// Pure: no Node modules.
import { briefText, type RenderedInput } from "./job-brief.ts";
import {
  MAX_INPUT_STRING,
  MAX_INPUT_TEXT,
  MAX_INPUTS_TEXT,
  MAX_PROVENANCE_IDS,
  canonicalJson,
  type InputSource,
  type JobInput,
} from "./job-inputs.ts";
import { KEY_REFERENCE, type KeyDeclarations } from "./keys.ts";
import { sharedRoles } from "./shapes/receipt.ts";
import { cloudValue, isShared } from "./shapes/share.ts";
import { roleProperty, validateValue } from "./shapes/validate.ts";
import type { ResolvedShape } from "./shapes/types.ts";
import {
  parseMeasure,
  type ListedStep,
  type QueryAnswer,
  type StepQuery,
  type StepRecord,
} from "./step-query.ts";

// ── What may leave the machine ─────────────────────────────────────────────

/** Record paths that name no team's data: grouping by them shows nothing a receipt holds. */
const PLAIN_GROUPS = new Set(["agent", "state", "contract", "revision"]);

/** A declared receipt's contract as the agent has it now: its shape and digest. */
export type CurrentContract = { shape: ResolvedShape; contract: string };

/**
 * Whether a usage field (`tokens`, `usd`) may leave the machine under a
 * receipt's contract: it has no usage role, or the role's object and that
 * field are shared. A usage role kept local keeps its fields here.
 */
export function usageFieldShared(shape: ResolvedShape, field: string) {
  const [, usage] = roleProperty(shape, "usage") ?? [];
  if (!usage) return true;
  if (!isShared(usage)) return false;
  if (usage.type !== "object" || !Object.hasOwn(usage.properties, field))
    return true;
  return isShared(usage.properties[field]!);
}

/**
 * Whether a record path's values may leave the machine in a row: a plain
 * record path, or a usage field every current contract shares.
 */
function pathLeaves(path: string, usageShared: (field: string) => boolean) {
  if (PLAIN_GROUPS.has(path)) return true;
  return path.startsWith("usage.") && usageShared(path.slice(6));
}

/**
 * Whether a query's rows may leave the machine: grouped by nothing, by a
 * record path that holds no receipt's data, by a usage field every
 * contract shares, or by a key declared `share: cloud`; and measuring only
 * counts and such usage fields.
 */
function rowsLeave(
  query: StepQuery,
  context: Pick<LeavingContext, "keys" | "usageShared">,
) {
  const by = query.group_by;
  const group =
    by === undefined ||
    pathLeaves(by, context.usageShared) ||
    (KEY_REFERENCE.test(by) && context.keys[by.slice(4)]?.share === "cloud");
  return (
    group &&
    query.measures.every((text) => {
      const measure = parseMeasure(text)!;
      return (
        !("path" in measure) || pathLeaves(measure.path, context.usageShared)
      );
    })
  );
}

/**
 * A listed step's record with only what may leave the machine, as the
 * control plane would keep it: a fixed receipt's verdict, findings as a
 * count, and usage; a declared receipt's value only when it was read with
 * the contract the agent has now (`digest`, the same name isn't enough)
 * and still is one of its values, then only what that contract shares
 * (`cloudValue`), and its roles read from that. Any other declared
 * receipt keeps no value, verdict, findings or usage.
 */
export function leavingRecord(
  record: StepRecord,
  current: CurrentContract | null,
  digest: string | null,
): StepRecord {
  if (record.contract === null)
    return {
      ...record,
      findings: Array.isArray(record.findings)
        ? record.findings.length
        : record.findings,
      value: null,
    };
  if (
    !current ||
    !record.value ||
    digest !== current.contract ||
    validateValue(current.shape, record.value).length > 0
  )
    return { ...record, verdict: null, findings: null, usage: {}, value: null };
  const roles = sharedRoles(current.shape, record.value);
  return {
    ...record,
    verdict: roles.verdict,
    findings: roles.findings,
    usage: roles.usage,
    value: cloudValue(current.shape, record.value),
  };
}

/** Why a remote runner's input has no rows, when it hasn't. */
export const ROWS_KEPT_HERE =
  "rows left out: the query groups or sums by a field that stays on this machine";

/** What decides what of a local answer leaves the machine. */
export type LeavingContext = {
  /** The receipt contract the agent has now, by agent and receipt name. */
  contracts: (agent: string, receipt: string) => CurrentContract | null;
  keys: Readonly<KeyDeclarations>;
  /** Whether every current contract shares this usage field. */
  usageShared: (field: string) => boolean;
  /** A run's name as it leaves: its ref, the hash reports name runs by. */
  refOf: (run: string) => string;
};

/**
 * An answer as a job that runs elsewhere gets it, from this machine's
 * ledger or from Cloud: each listed step named by its run's ref, never
 * the run's name, which can hold a key kept here. A local answer's
 * records keep only what `leavingRecord` keeps, and its rows go only when
 * `rowsLeave`, else a note says they were left out. A Cloud answer holds
 * only what the control plane keeps already.
 */
export function leavingAnswer(
  answer: QueryAnswer,
  query: StepQuery,
  context: LeavingContext,
): QueryAnswer {
  const named = (step: ListedStep) => ({
    run: context.refOf(step.run),
    step: step.step,
    at: step.at,
  });
  if (answer.source === "cloud")
    return {
      ...answer,
      ...(answer.steps
        ? {
            steps: answer.steps.map((step) => ({
              ...named(step),
              record: step.record,
            })),
          }
        : {}),
    };
  const keep = rowsLeave(query, context);
  return {
    ...answer,
    rows: keep ? answer.rows : [],
    notes: keep ? answer.notes : [...(answer.notes ?? []), ROWS_KEPT_HERE],
    ...(answer.steps
      ? {
          steps: answer.steps.map((step) => ({
            ...named(step),
            record: leavingRecord(
              step.record,
              step.record.contract === null
                ? null
                : context.contracts(step.record.agent, step.record.contract),
              step.contract_digest ?? null,
            ),
          })),
        }
      : {}),
  };
}

// ── In the brief ───────────────────────────────────────────────────────────

/** Every string in a value as a brief holds untrusted text: no controls, cut long. */
function cleaned(value: unknown): unknown {
  if (typeof value === "string") {
    const text = briefText(value);
    if (text.length <= MAX_INPUT_STRING) return text;
    const code = text.charCodeAt(MAX_INPUT_STRING - 1);
    const end =
      code >= 0xd800 && code <= 0xdbff
        ? MAX_INPUT_STRING - 1
        : MAX_INPUT_STRING;
    return `${text.slice(0, end)}[cut: ${text.length - end} more characters]`;
  }
  if (Array.isArray(value)) return value.map(cleaned);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        briefText(key),
        cleaned(item),
      ]),
    );
  return value;
}

/** A step's id, as provenance and `{{ inputs.<name>.ids }}` name it. */
export const stepIdOf = (step: Pick<ListedStep, "run" | "step">) =>
  `${step.run}#${step.step}`;

/** A listed step as one line: its run, step, time and record. */
const stepLine = (step: ListedStep) =>
  canonicalJson(
    cleaned({
      run: step.run,
      step: step.step,
      at: step.at,
      ...step.record,
    }),
  );

/** Newest first, then by run and step: the same answer is the same text. */
const inOrder = (steps: readonly ListedStep[]) =>
  [...steps].sort(
    (a, b) =>
      Date.parse(b.at) - Date.parse(a.at) ||
      (a.run < b.run ? -1 : a.run > b.run ? 1 : 0) ||
      (a.step < b.step ? -1 : a.step > b.step ? 1 : 0),
  );

/** One input, rendered: its block of text and the steps shown in it. */
export type InputReading = RenderedInput & {
  /** The steps shown, in order. */
  shown: { run: string; step: string }[];
};

/**
 * An input's answer as the brief holds it, in at most `max` characters: a
 * heading line (the query, where it was read, its window and how many
 * steps), then each row and each listed step as one line of JSON with its
 * keys in order, every string untrusted text (controls removed, cut at
 * MAX_INPUT_STRING). Lines past `max` are left out and a last line says
 * how many. The ids are the steps shown.
 */
export function renderInput(
  name: string,
  answer: QueryAnswer,
  input: Pick<JobInput, "query">,
  max = MAX_INPUT_TEXT,
): InputReading {
  const steps = inOrder(answer.steps ?? []);
  const lines = [
    `[input ${name}: query ${input.query}, ${answer.source}, last ${answer.since}, ${steps.length} step${steps.length === 1 ? "" : "s"}${answer.group_by ? `, by ${answer.group_by}` : ""}]`,
    ...(answer.notes ?? []).map((note) => `[note: ${briefText(note)}]`),
  ];
  const rows = answer.rows.map((row) =>
    canonicalJson(cleaned({ group: row.group, ...row.values })),
  );
  if (answer.truncated) lines.push("[note: more groups than shown]");
  const body = [
    ...rows.map((line) => ({ line, step: null as ListedStep | null })),
    ...steps.map((step) => ({ line: stepLine(step), step })),
  ];
  const shown: InputReading["shown"] = [];
  let size = lines.join("\n").length;
  let left = body.length;
  for (const { line, step } of body) {
    // Room for this line and the note that would follow it.
    if (size + 1 + line.length + 64 > max) break;
    lines.push(line);
    size += 1 + line.length;
    left -= 1;
    if (step) shown.push({ run: step.run, step: step.step });
  }
  if (left > 0) lines.push(`[cut: ${left} more lines]`);
  if (!steps.length && !rows.length) lines.push("[nothing matched]");
  return {
    text: lines.join("\n"),
    // One id a line, each a JSON string: a run's name can hold anything.
    ids: shown.map((step) => JSON.stringify(stepIdOf(step))).join("\n"),
    count: steps.length,
    shown,
  };
}

/** What one input read, as an attempt's `run.started` records it: ids, never values. */
export type InputProvenance = {
  name: string;
  query: string;
  /** The saved query's digest, as it was read. */
  digest: string;
  source: InputSource;
  /** How many steps the query returned. */
  count: number;
  /** The steps shown in the brief, up to MAX_PROVENANCE_IDS. */
  steps: { run: string; step: string }[];
};

/** An input's provenance, from its reading. */
export const provenanceOf = (
  name: string,
  input: Pick<JobInput, "query" | "source">,
  digest: string,
  reading: InputReading,
): InputProvenance => ({
  name,
  query: input.query,
  digest,
  source: input.source,
  count: reading.count,
  steps: reading.shown.slice(0, MAX_PROVENANCE_IDS),
});

/**
 * Each input's room in the brief, in declared order: its own cap, and
 * what is left of MAX_INPUTS_TEXT once the inputs before it took theirs.
 */
export function inputRoom(used: number) {
  return Math.max(0, Math.min(MAX_INPUT_TEXT, MAX_INPUTS_TEXT - used));
}
