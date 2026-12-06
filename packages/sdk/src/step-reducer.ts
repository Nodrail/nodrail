// The step query over the local run ledger: what `nodrail runs query`, MCP
// `query_steps` without Cloud and `nodrail-policy runs report` read. The
// control plane answers the same query in SQL. Pure.
import { keyReferenced } from "./keys.ts";
import { agentName } from "./names.ts";
import type { PolicyGate, Requirement } from "./policies.ts";
import { pinnedKeys } from "./run-keys.ts";
import { accepts } from "./run-receipts.ts";
import type { RunEvent } from "./runs.ts";
import {
  MAX_QUERY_GROUPS,
  fieldOf,
  gateCovers,
  newestSteps,
  numberAt,
  parseMeasure,
  requirementsByAgent,
  sinceMs,
  sortRows,
  stepRecord,
  tidy,
  type FirstPass,
  type GateFails,
  type ListedStep,
  type Measure,
  type QueryAnswer,
  type QueryRow,
  type StepQuery,
  type StepRecord,
} from "./step-query.ts";

type Finished = Extract<RunEvent, { type: "step.finished" }>;
type Action = Extract<RunEvent, { type: "action" }>;
type Scalar = string | number | boolean;

export type QueryContext = {
  /** The gates first_pass and gate_fail_rate read. */
  gates?: readonly PolicyGate[];
  /** Whether a run merged a pull request: per_merged is null without it. */
  merged?: (run: string) => boolean;
  now?: Date;
};

type Run = { run: string; events: readonly RunEvent[] };

type Tally = {
  group: Scalar | null;
  count: number;
  sums: Map<string, number | null>;
  merged: Map<string, { sum: number | null; runs: Set<string> }>;
  firstPass: FirstPass;
  gateFails: GateFails;
};

const add = (total: number | null, value: number | null) =>
  value === null ? total : (total ?? 0) + value;

const emptyRecord: StepRecord = {
  agent: "",
  verdict: null,
  findings: null,
  usage: {},
  state: null,
  contract: null,
  value: null,
};

/** Denied: what a gate does to a call it holds. */
const isHeld = (event: Action) => event.outcome === "deny";

/** What one query reads, worked out once for every run. */
class Reduction {
  readonly groups = new Map<string, Tally>();
  readonly listed: ListedStep[] = [];
  readonly measures: Measure[];
  readonly required: Map<string, Requirement[]>;
  private readonly after: number;
  private readonly agent: string | null;
  private readonly key: string | null;

  constructor(
    readonly query: StepQuery,
    readonly context: QueryContext,
  ) {
    this.after = (context.now ?? new Date()).getTime() - sinceMs(query.since);
    this.agent = query.agent === undefined ? null : agentName(query.agent);
    this.key = keyReferenced(query.group_by);
    this.measures = query.measures.map((text) => parseMeasure(text)!);
    this.required = requirementsByAgent(context.gates ?? []);
  }

  inWindow = (at: string) => Date.parse(at) >= this.after;

  kept = (record: StepRecord) =>
    (this.agent === null || record.agent === this.agent) &&
    Object.entries(this.query.where ?? {}).every(([path, values]) => {
      const found = fieldOf(record, path);
      return found !== null && values.includes(String(found));
    });

  tallyOf(record: StepRecord, keys: Record<string, string>) {
    const by = this.query.group_by;
    const group = !by
      ? null
      : this.key
        ? (keys[this.key] ?? null)
        : fieldOf(record, by);
    const id = JSON.stringify(group);
    let tally = this.groups.get(id);
    if (!tally) {
      tally = {
        group,
        count: 0,
        sums: new Map(),
        merged: new Map(),
        firstPass: { count: 0, of: 0 },
        gateFails: { held: 0, of: 0 },
      };
      this.groups.set(id, tally);
    }
    return tally;
  }

  /** count, sum and per_merged of one kept step. */
  measure(tally: Tally, record: StepRecord, run: string, merged: boolean) {
    tally.count += 1;
    for (const measure of this.measures) {
      if (measure.kind === "sum")
        tally.sums.set(
          measure.path,
          add(
            tally.sums.get(measure.path) ?? null,
            numberAt(record, measure.path),
          ),
        );
      if (measure.kind !== "per_merged" || !merged) continue;
      const held = tally.merged.get(measure.path) ?? {
        sum: null,
        runs: new Set<string>(),
      };
      held.sum = add(held.sum, numberAt(record, measure.path));
      held.runs.add(run);
      tally.merged.set(measure.path, held);
    }
  }

  /** first_pass: the run's first step of an agent a gate names. */
  firstPass(tally: Tally, event: Finished) {
    const requirements = this.required.get(event.agent);
    if (!requirements) return;
    tally.firstPass.of += 1;
    if (requirements.some((each) => accepts(event, each)))
      tally.firstPass.count += 1;
  }

  steps({ run, events }: Run, keys: Record<string, string>) {
    const merged = this.context.merged?.(run) ?? false;
    const records = new Map<string, StepRecord>();
    const seen = new Set<string>();
    for (const event of events) {
      if (event.type !== "step.finished" || !this.inWindow(event.at)) continue;
      const record = stepRecord(event);
      records.set(event.step, record);
      const first = !seen.has(event.agent);
      seen.add(event.agent);
      if (!this.kept(record)) continue;
      if (this.query.list)
        this.listed.push({ run, step: event.step, at: event.at, record });
      const tally = this.tallyOf(record, keys);
      this.measure(tally, record, run, merged);
      if (first) this.firstPass(tally, event);
    }
    return records;
  }

  /** gate_fail_rate: calls a gate is about, held or not, whoever decided. */
  actions(
    events: readonly RunEvent[],
    keys: Record<string, string>,
    records: Map<string, StepRecord>,
  ) {
    const gates = this.context.gates ?? [];
    for (const event of events) {
      if (event.type !== "action" || !this.inWindow(event.at)) continue;
      if (!gateCovers(gates, event.tool, event.operation)) continue;
      const record = (event.step && records.get(event.step)) || {
        ...emptyRecord,
        agent: event.agent,
      };
      if (!this.kept(record)) continue;
      const tally = this.tallyOf(record, keys);
      tally.gateFails.of += 1;
      if (isHeld(event)) tally.gateFails.held += 1;
    }
  }
}

function rowOf(tally: Tally, measures: Measure[], knowsMerges: boolean) {
  const values: QueryRow["values"] = {};
  for (const measure of measures) {
    if (measure.kind === "count") values[measure.text] = tally.count;
    else if (measure.kind === "first_pass")
      values[measure.text] = tally.firstPass;
    else if (measure.kind === "gate_fail_rate")
      values[measure.text] = tally.gateFails;
    else if (measure.kind === "sum")
      values[measure.text] = tidy(tally.sums.get(measure.path) ?? null);
    else if (measure.kind === "per_merged") {
      const held = tally.merged.get(measure.path);
      values[measure.text] = knowsMerges
        ? { sum: tidy(held?.sum ?? null), merged: held?.runs.size ?? 0 }
        : null;
    }
  }
  return { group: tally.group, values };
}

/**
 * The query over the local run ledger's runs. A step counts once, at its
 * finish in the window; first_pass reads each run's first step in the
 * window of an agent a gate names; gate_fail_rate reads the calls a gate is
 * about (by tool and operation), held or not, whoever decided them.
 */
export function queryRuns(
  runs: readonly Run[],
  query: StepQuery,
  context: QueryContext = {},
): QueryAnswer {
  const reduction = new Reduction(query, context);
  const gateFails = reduction.measures.some(
    (measure) => measure.kind === "gate_fail_rate",
  );
  for (const run of runs) {
    const keys = pinnedKeys(run.events);
    if (
      Object.entries(query.keys ?? {}).some(
        ([name, value]) => keys[name] !== value,
      )
    )
      continue;
    const records = reduction.steps(run, keys);
    if (gateFails) reduction.actions(run.events, keys, records);
  }
  const rows = sortRows([...reduction.groups.values()]).map((tally) =>
    rowOf(tally, reduction.measures, context.merged !== undefined),
  );
  return {
    source: "local",
    since: query.since,
    group_by: query.group_by ?? null,
    measures: query.measures,
    rows: rows.slice(0, MAX_QUERY_GROUPS),
    truncated: rows.length > MAX_QUERY_GROUPS,
    ...(query.list ? { steps: newestSteps(reduction.listed, query.list) } : {}),
  };
}
