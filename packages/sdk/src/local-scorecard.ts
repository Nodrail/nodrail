import { agentName } from "./names.ts";
import { keyReferenced } from "./keys.ts";
import { pinnedKeys } from "./run-keys.ts";
import { isAgentEvent, type RunEvent } from "./runs.ts";
import { valueAt } from "./shapes/validate.ts";

type Run = { run: string; events: RunEvent[] };
type Finished = Extract<RunEvent, { type: "step.finished" }>;
type Options = {
  since?: Date;
  agent?: string;
  /** `agent`, or `key.<name>`: by the value each run pinned for the key. */
  by?: string;
  /** Only runs whose pinned keys have these values. */
  keys?: Readonly<Record<string, string>>;
  field?: string;
  attributes?: (event: Finished) => Record<string, unknown>;
};

type Tally = {
  key: string | null;
  runs: Set<string>;
  agents: Set<string>;
  executions: Set<string>;
  steps: number;
  verdicts: Map<string | null, number>;
  actions: number;
  held: number;
  usd: number | null;
  tokens: number | null;
};

function tallyFor(key: string | null): Tally {
  return {
    key,
    runs: new Set(),
    agents: new Set(),
    executions: new Set(),
    steps: 0,
    verdicts: new Map(),
    actions: 0,
    held: 0,
    usd: null,
    tokens: null,
  };
}

function recordEvent(
  tally: Tally,
  event: Extract<RunEvent, { type: "step.finished" | "action" }>,
) {
  if (event.type === "step.finished") {
    tally.steps += 1;
    tally.verdicts.set(
      event.verdict,
      (tally.verdicts.get(event.verdict) ?? 0) + 1,
    );
    if (event.usage.usd !== undefined)
      tally.usd = (tally.usd ?? 0) + event.usage.usd;
    if (event.usage.tokens !== undefined)
      tally.tokens = (tally.tokens ?? 0) + event.usage.tokens;
    return;
  }
  tally.actions += 1;
  if (event.outcome !== "allow") tally.held += 1;
}

function includeEvent(
  event: RunEvent,
  after: number,
  agent: string | null,
): event is Extract<RunEvent, { type: "step.finished" | "action" }> {
  return (
    isAgentEvent(event) &&
    (event.type === "step.finished" || event.type === "action") &&
    Date.parse(event.at) >= after &&
    (agent === null || agentName(event.agent) === agent)
  );
}

const scalar = (value: unknown) =>
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));

type Grouping = {
  groups: Map<string | null, Tally>;
  matchingRuns: Set<string>;
  options: Options;
  after: number;
  agent: string | null;
  /** By field: the finished executions seen, and those with a value. */
  coverage: { executions: Set<string>; attributed: Set<string> };
};

function addEvent(
  grouping: Grouping,
  run: string,
  value: string | null,
  event: RunEvent,
) {
  const { groups, matchingRuns, options, after, agent, coverage } = grouping;
  if (!includeEvent(event, after, agent)) return;
  if (options.field && event.type !== "step.finished") return;
  const execution = `${run}/${event.step}`;
  const fieldValue =
    options.field && event.type === "step.finished"
      ? valueAt(options.attributes?.(event) ?? {}, options.field.split("."))
      : null;
  if (options.field) {
    coverage.executions.add(execution);
    if (!scalar(fieldValue)) return;
    coverage.attributed.add(execution);
  }
  const key = options.field
    ? JSON.stringify(fieldValue)
    : keyReferenced(options.by)
      ? value
      : event.agent;
  const tally = groups.get(key) ?? tallyFor(key);
  groups.set(key, tally);
  matchingRuns.add(run);
  tally.runs.add(run);
  // Agents and executions are what finished, as Cloud counts them.
  if (event.type === "step.finished") {
    tally.agents.add(agentName(event.agent));
    tally.executions.add(execution);
  }
  recordEvent(tally, event);
}

function scorecardRow(tally: Tally, field?: string) {
  const { runs, verdicts, usd, tokens, key, agents, executions, ...row } =
    tally;
  return {
    ...row,
    key: field ? JSON.parse(key as string) : key,
    agents: agents.size,
    executions: executions.size,
    runs: runs.size,
    verdicts: [...verdicts].map(([verdict, count]) => ({ verdict, count })),
    receiptUsage: {
      usd: usd === null ? null : Number(usd.toFixed(9)),
      tokens,
    },
  };
}

/** Counts finished steps, intercepted actions and receipt usage in the local ledger. */
export function localScorecard(runs: Run[], options: Options = {}) {
  const by = options.by ?? "agent";
  const grouped = keyReferenced(by);
  const after = options.since?.getTime() ?? -Infinity;
  const agent = options.agent === undefined ? null : agentName(options.agent);
  const groups = new Map<string | null, Tally>();
  const matchingRuns = new Set<string>();
  const coverage = {
    executions: new Set<string>(),
    attributed: new Set<string>(),
  };
  const grouping = { groups, matchingRuns, options, after, agent, coverage };
  for (const { run, events } of runs) {
    const pinned = pinnedKeys(events);
    if (
      Object.entries(options.keys ?? {}).some(
        ([name, value]) => pinned[name] !== value,
      )
    )
      continue;
    const value = grouped ? (pinned[grouped] ?? null) : null;
    for (const event of events) addEvent(grouping, run, value, event);
  }
  return {
    by: options.field ? ("field" as const) : by,
    field: options.field ?? null,
    field_coverage: options.field
      ? {
          executions: coverage.executions.size,
          attributed: coverage.attributed.size,
        }
      : null,
    runs: matchingRuns.size,
    rows: [...groups.values()]
      .sort((a, b) => (a.key ?? "").localeCompare(b.key ?? ""))
      .map((tally) => scorecardRow(tally, options.field)),
  };
}
