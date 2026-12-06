import "server-only";
import type { PolicyGate } from "@nodrail/sdk";
import type { RunUsageDto } from "@/contracts/v1/usage";
import { outcomeRangeFor } from "@/contracts/v1/outcomes";
import type { ReportWindow } from "@/contracts/v1/reports";
import type { WorkspaceContext } from "@/server/db/context";
import { windowStart } from "@/server/modules/insights/window";
import {
  outcomeInsightsByAgentName,
  outcomeInsights,
  UNMEASURED_KEY,
} from "@/server/modules/outcomes/reads";
import { storedRunPolicy } from "@/server/modules/runs/policy";
import {
  breakdownOf,
  usageBy,
  usageKeyFilters,
  visible,
} from "@/server/modules/usage/reads";
import {
  breakdownKey,
  hasKeys,
  type KeyBreakdown,
  type KeyFilters,
} from "@/contracts/v1/keys";
import { findEnvironment } from "@/server/modules/workspaces";
import { loadRows } from "./index";
import {
  reportedAttribution,
  reportedSteps,
  type ReportedStep,
} from "./reported-attribution";
import { groupExecutionsByField, valueAt } from "./scorecard-fields";
import {
  checkReports,
  covers,
  requirementsByAgent,
  type ReportAction,
  type ReportStep,
} from "./compute";
type Options = {
  days: ReportWindow;
  by: "agent" | KeyBreakdown;
  field?: string;
  agent?: string;
  /** Only runs with these values of declared keys. */
  keys?: KeyFilters;
};
type RunKeys = Record<string, string>;
type Group = {
  steps: ReportStep[];
  actions: ReportAction[];
  runs: Set<string>;
  agents: Set<string>;
  executions: Set<string>;
};
function scorecardGateCounts(actions: ReportAction[], gates: PolicyGate[]) {
  const evaluated = actions.filter(
    (action) =>
      action.hold?.kind === "gate" ||
      (action.decidedBy === "server" &&
        gates.some((gate) => covers(gate, action))),
  ).length;
  return {
    held: actions.filter((action) => action.hold?.kind === "gate").length,
    evaluated,
  };
}
function scorecardFirstPass(steps: ReportStep[], gates: PolicyGate[]) {
  return checkReports(
    steps.map((step) => ({
      ...step,
      agent: step.agent.toLowerCase(),
      verdict: step.verdict?.toLowerCase() ?? null,
    })),
    requirementsByAgent(gates),
  ).reduce(
    (total, check) => ({
      count: total.count + check.firstTry,
      of: total.of + check.runs,
    }),
    { count: 0, of: 0 },
  );
}
type GroupingOptions = {
  by: Options["by"];
  field?: string;
  filter?: string;
  keys?: KeyFilters;
};
type GroupState = {
  groups: Map<string, Group>;
  executionsSeen: number;
  executionsWithField: number;
};
type RowInput = {
  name: string;
  keys: RunKeys;
  run: string;
  attributes: Record<string, unknown>;
  agentId: string;
  executionId: string;
  execution: boolean;
};
const emptyGroup = (): Group => ({
  steps: [],
  actions: [],
  runs: new Set(),
  agents: new Set(),
  executions: new Set(),
});
function groupFor(state: GroupState, key: string) {
  const found = state.groups.get(key);
  if (found) return found;
  const created = emptyGroup();
  state.groups.set(key, created);
  return created;
}
function rowFor(state: GroupState, options: GroupingOptions, input: RowInput) {
  const normalized = input.name.toLowerCase();
  if (options.filter !== undefined && normalized !== options.filter)
    return null;
  if (!hasKeys(input.keys, options.keys)) return null;
  const selected = options.field
    ? valueAt(input.attributes, options.field)
    : null;
  if (options.field && input.execution) {
    state.executionsSeen += 1;
    if (selected !== null) state.executionsWithField += 1;
  }
  if (options.field && selected === null) return null;
  const key = options.field
    ? JSON.stringify(selected)
    : options.by === "agent"
      ? normalized
      : (input.keys[breakdownKey(options.by)!] ?? "");
  const row = groupFor(state, key);
  row.runs.add(input.run);
  if (input.execution) {
    row.agents.add(input.agentId);
    row.executions.add(input.executionId);
  }
  return row;
}
function addConnectedSteps(
  state: GroupState,
  connected: Awaited<ReturnType<typeof loadRows>>,
  keysByRun: Map<string, RunKeys>,
  options: GroupingOptions,
) {
  const steps = connected.steps.filter(
    (step) =>
      step.finishedAt &&
      (options.filter === undefined ||
        step.agent.toLowerCase() === options.filter),
  );
  if (options.field) {
    const groups = groupExecutionsByField(steps, options.field);
    state.executionsSeen = steps.length;
    state.executionsWithField = groups.reduce(
      (count, each) => count + each.executions.length,
      0,
    );
    for (const { value, agents, executions } of groups) {
      const row = groupFor(state, JSON.stringify(value));
      row.agents = agents;
      for (const step of executions) {
        row.steps.push(step);
        row.runs.add(step.runId);
        row.executions.add(`connected:${step.id}`);
      }
    }
    return;
  }
  for (const step of steps)
    rowFor(state, options, {
      name: step.agent,
      keys: keysByRun.get(step.runId) ?? {},
      run: step.runId,
      attributes: step.attributes,
      agentId: step.agentId,
      executionId: `connected:${step.id}`,
      execution: true,
    })?.steps.push(step);
}
function addActions(
  state: GroupState,
  connected: Awaited<ReturnType<typeof loadRows>>,
  keysByRun: Map<string, RunKeys>,
  options: GroupingOptions,
) {
  const steps = new Map(
    connected.steps.map((step) => [`${step.runId}/${step.stepKey}`, step]),
  );
  for (const action of connected.actions) {
    const step = action.stepKey
      ? steps.get(`${action.runId}/${action.stepKey}`)
      : undefined;
    rowFor(state, options, {
      name: action.agent,
      keys: keysByRun.get(action.runId) ?? {},
      run: action.runId,
      attributes: step?.attributes ?? {},
      agentId: step?.agentId ?? action.agent,
      executionId: `action:${action.id}`,
      execution: false,
    })?.actions.push(action);
  }
}
function addReportedSteps(
  state: GroupState,
  reported: ReportedStep[],
  options: GroupingOptions,
) {
  if (options.field) return;
  for (const local of reported) {
    const runId = `reported:${local.run_id}`;
    rowFor(state, options, {
      name: local.agent,
      keys: local.keys,
      run: runId,
      attributes: {},
      // One agent across its runs, as field mode counts it: by project.
      agentId: `project:${local.project}:${local.agent.toLowerCase()}`,
      executionId: `reported:${local.run_id}:${local.step}`,
      execution: true,
    })?.steps.push({
      runId,
      stepKey: local.step,
      agent: local.agent,
      startedAt: null,
      finishedAt: local.at,
      verdict: local.verdict,
    });
  }
}
function groupRuns(
  connected: Awaited<ReturnType<typeof loadRows>>,
  reported: ReportedStep[],
  options: GroupingOptions,
) {
  const state: GroupState = {
    groups: new Map(),
    executionsSeen: 0,
    executionsWithField: 0,
  };
  const keys = new Map(connected.runs.map((run) => [run.id, run.keys]));
  addConnectedSteps(state, connected, keys, options);
  addActions(state, connected, keys, options);
  addReportedSteps(state, reported, options);
  return { ...state, group: (key: string) => groupFor(state, key) };
}
async function scorecardOutcomes(
  context: WorkspaceContext,
  environmentSlug: string,
  { days, by, field, agent: filter, keys }: Options,
) {
  const name = breakdownKey(by);
  const filters = Object.keys(keys ?? {});
  // Outcomes describe a value's whole work: never one agent's share of it,
  // and narrowed by key only to the value the rows are grouped by.
  const outcomes =
    field !== undefined ||
    (name !== null && filter !== undefined) ||
    filters.some((each) => each !== name)
      ? null
      : by === "agent"
        ? await outcomeInsightsByAgentName(
            context,
            environmentSlug,
            outcomeRangeFor(days),
          )
        : await outcomeInsights(
            context,
            environmentSlug,
            outcomeRangeFor(days),
            by,
          );
  const byOutcome = new Map(
    (outcomes?.rows ?? []).flatMap((row) => {
      if (row.key === UNMEASURED_KEY) return [];
      const key =
        name !== null || row.key === "" ? row.key : row.label.toLowerCase();
      if (by === "agent" && filter !== undefined && key !== filter) return [];
      if (name !== null && keys?.[name] !== undefined && key !== keys[name])
        return [];
      return [[key, row] as const];
    }),
  );
  return { byOutcome, truncated: outcomes?.truncated ?? false };
}
type Outcome = Awaited<ReturnType<typeof outcomeInsights>>["rows"][number];
function scorecardRow(input: {
  key: string;
  row: Group;
  gates: PolicyGate[];
  field?: string;
  measured?: RunUsageDto;
  shipped?: Outcome;
}) {
  const { key, row, gates, field, measured, shipped } = input;
  const verdicts = new Map<string | null, number>();
  for (const { verdict } of row.steps) {
    const name = verdict?.toLowerCase() ?? null;
    verdicts.set(name, (verdicts.get(name) ?? 0) + 1);
  }
  return {
    key: field ? JSON.parse(key) : key || null,
    runs: row.runs.size,
    steps: row.steps.length,
    agents: row.agents.size,
    executions: row.executions.size,
    verdicts: [...verdicts].map(([verdict, count]) => ({
      verdict,
      count,
    })),
    firstPass: scorecardFirstPass(row.steps, gates),
    gate: scorecardGateCounts(row.actions, gates),
    measuredUsage: measured
      ? { costUsd: measured.costUsd, tokens: measured.tokens }
      : null,
    outcomes: shipped
      ? {
          merged: shipped.merged,
          surviving: shipped.surviving,
          costPerMergedUsd: shipped.costPerMergedUsd,
          costPerSurvivingUsd: shipped.costPerSurvivingUsd,
        }
      : null,
  };
}
export async function getScorecard(
  context: WorkspaceContext,
  environmentSlug: string,
  { days, by, field, agent, keys }: Options,
) {
  const environment = await findEnvironment(context, environmentSlug);
  const args = [context.workspaceId, environment.id, days];
  const policy = await storedRunPolicy(context, environment.id);
  const connected = await loadRows(
    context,
    args,
    policy.gates,
    field !== undefined,
  );
  const reported =
    field === undefined
      ? await reportedSteps(context, environment.id, days)
      : [];
  if (field !== undefined)
    connected.steps.push(
      ...(await reportedAttribution(context, environment.id, days)),
    );
  const filter = agent?.toLowerCase();
  const { groups, group, executionsSeen, executionsWithField } = groupRuns(
    connected,
    reported,
    { by, field, filter, keys },
  );
  const scope = visible(context, 4);
  const values = Object.values(keys ?? {});
  const usage = field
    ? new Map<string, RunUsageDto>()
    : await usageBy(
        context,
        by === "agent"
          ? "coalesce(lower(p.agent_name), '')"
          : breakdownOf(by).key,
        `p.workspace_id = $1 AND p.environment_id = $2
     AND p.window_end >= ${windowStart} AND ${scope.where}
     AND ($6::text IS NULL OR lower(p.agent_name) = $6)
     ${usageKeyFilters(keys, 7)}`,
        [...args, ...scope.params, filter ?? null, ...values],
      );
  const { byOutcome, truncated } = await scorecardOutcomes(
    context,
    environmentSlug,
    { days, by, field, agent: filter, keys },
  );
  for (const key of usage.keys()) group(key);
  for (const key of byOutcome.keys()) group(key);
  return {
    source: "cloud" as const,
    days,
    by: field ? ("field" as const) : by,
    field: field ?? null,
    fieldCoverage: field
      ? { executions: executionsSeen, attributed: executionsWithField }
      : null,
    outcomesTruncated: truncated,
    rows: [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, row]) =>
        scorecardRow({
          key,
          row,
          gates: policy.gates,
          field,
          measured: field ? undefined : usage.get(key),
          shipped: field ? undefined : byOutcome.get(key),
        }),
      ),
  };
}
