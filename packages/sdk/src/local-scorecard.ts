import { agentName } from "./names.ts";
import { pinnedIssue } from "./run-issue.ts";
import { isAgentEvent, type RunEvent } from "./runs.ts";

type Run = { run: string; events: RunEvent[] };
type Options = { since?: Date; agent?: string; by?: "agent" | "issue" };

type Tally = {
  key: string | null;
  runs: Set<string>;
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

/** Counts finished steps, intercepted actions and receipt usage in the local ledger. */
export function localScorecard(runs: Run[], options: Options = {}) {
  const by = options.by ?? "agent";
  const after = options.since?.getTime() ?? -Infinity;
  const agent = options.agent === undefined ? null : agentName(options.agent);
  const groups = new Map<string | null, Tally>();
  const matchingRuns = new Set<string>();
  for (const { run, events } of runs) {
    const issue = by === "issue" ? (pinnedIssue(events)?.issue ?? null) : null;
    for (const event of events) {
      if (!includeEvent(event, after, agent)) continue;
      const key = by === "agent" ? event.agent : issue;
      const tally = groups.get(key) ?? tallyFor(key);
      groups.set(key, tally);
      matchingRuns.add(run);
      tally.runs.add(run);
      recordEvent(tally, event);
    }
  }
  return {
    by,
    runs: matchingRuns.size,
    rows: [...groups.values()]
      .sort((a, b) => (a.key ?? "").localeCompare(b.key ?? ""))
      .map(({ runs, verdicts, usd, tokens, ...row }) => ({
        ...row,
        runs: runs.size,
        verdicts: [...verdicts].map(([verdict, count]) => ({ verdict, count })),
        receiptUsage: {
          usd: usd === null ? null : Number(usd.toFixed(9)),
          tokens,
        },
      })),
  };
}
