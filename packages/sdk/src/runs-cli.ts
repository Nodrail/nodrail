// `nodrail-policy runs`: what the local ledger recorded, for people to read.
import {
  ledgerDirectory,
  readRun,
  readRuns,
  type Environment,
} from "./ledger.ts";
import type { RunEvent } from "./runs.ts";
import type { StepQuery } from "./step-query.ts";
import { queryRuns } from "./step-reducer.ts";
import { pinnedKeys } from "./run-keys.ts";

type Out = { log: (text: string) => void; error: (text: string) => void };

const time = (at: string) => at.slice(0, 16).replace("T", " ");

type Describers = {
  [Type in RunEvent["type"]]: (
    event: Extract<RunEvent, { type: Type }>,
  ) => string;
};

/** One line for each kind of event, as people read the ledger. */
const describers: Describers = {
  "step.started": (event) => `${event.agent} started`,
  "step.finished": (event) => {
    const findings = event.findings.length
      ? ` (${event.findings.join(", ")})`
      : "";
    return `${event.agent} finished: ${event.verdict ?? "no receipt"}${findings}`;
  },
  action: (event) =>
    `${event.agent} ${event.tool} ${event.operation}: ${event.outcome}`,
  "action.result": (event) =>
    `${event.agent} call ${event.key} ${event.execution}`,
  "run.stopped": (event) =>
    `run stopped by ${event.guard ? `guard ${event.guard}` : "a person"}: ${event.reason}`,
  "run.resumed": (event) =>
    event.by === "person"
      ? "run resumed by a person"
      : "run stop handed to the control plane, which holds it now",
  "run.key": (event) =>
    event.ignored
      ? `key ${event.name} ${event.value} from ${event.source} ignored: the run has another`
      : `key ${event.name} is ${event.value} (from ${event.source})`,
  "connection.call": (event) => {
    const { connection, operation, execution, input, result } = event.call;
    const checks = [
      input ? `input ${input.state}` : null,
      result ? `result ${result.state}` : null,
    ].filter(Boolean);
    return `${event.agent} ${connection} ${operation} through its connector: ${execution}${checks.length ? ` (${checks.join(", ")})` : ""}`;
  },
  "budget.reserved": (event) =>
    `${event.agent} ${event.tool} ${event.operation}: budget ${event.budget} reserved ${event.amount} ${event.unit}`,
  "budget.settled": (event) =>
    `budget reservation ${event.key} ${event.state} (by ${event.by}${event.note ? `: ${event.note}` : ""})`,
  "budget.measured": (event) =>
    `${event.agent} ${event.tool} ${event.operation}: measured ${event.path} ${event.amount ?? "unknown"}`,
};

const describe = (event: RunEvent) =>
  (describers[event.type] as (event: RunEvent) => string)(event);

/** One line per step and per held action; allowed actions are only counted. */
function show(run: string, events: RunEvent[], out: Out) {
  out.log(`Run ${run}`);
  let allowed = 0;
  const flush = () => {
    if (allowed) out.log(`                   ${allowed} allowed actions`);
    allowed = 0;
  };
  for (const event of events) {
    if (event.type === "action" && event.outcome === "allow") {
      allowed += 1;
      continue;
    }
    flush();
    out.log(`  ${time(event.at)}  ${describe(event)}`);
  }
  flush();
}

/** The whole ledger: the report reads every run it keeps, however old. */
const WHOLE_LEDGER = "9999d";

/**
 * Per agent: steps and verdicts (the step query, by verdict), and how many
 * of its actions were held.
 */
function report(runs: { run: string; events: RunEvent[] }[], out: Out) {
  out.log(`${runs.length} runs`);
  const held = new Map<string, number>();
  for (const { events } of runs)
    for (const event of events)
      if (event.type === "action")
        held.set(
          event.agent,
          (held.get(event.agent) ?? 0) + (event.outcome === "allow" ? 0 : 1),
        );
  const byVerdict = (agent: string) =>
    queryRuns(runs, {
      agent,
      since: WHOLE_LEDGER,
      group_by: "verdict",
      measures: ["count"],
    } satisfies StepQuery).rows;
  const agents = queryRuns(runs, {
    since: WHOLE_LEDGER,
    group_by: "agent",
    measures: ["count"],
  }).rows.map((row) => String(row.group));
  for (const agent of [...new Set([...agents, ...held.keys()])].sort()) {
    const verdicts = byVerdict(agent);
    const count = (row: (typeof verdicts)[number]) => Number(row.values.count);
    const steps = verdicts.reduce((sum, row) => sum + count(row), 0);
    const said = verdicts.map(
      (row) => `${row.group ?? "no receipt"} ${count(row)}`,
    );
    out.log(
      `  ${agent}: ${steps} steps${said.length ? ` (${said.join(", ")})` : ""}, ${held.get(agent) ?? 0} actions held`,
    );
  }
}

export function checkRunsArgs([what = "list", run, ...rest]: string[]) {
  if (
    rest.length > 0 ||
    !["list", "show", "report"].includes(what) ||
    (what === "show" ? !run : run !== undefined)
  )
    throw new Error("Usage: nodrail-policy runs [list | show <run> | report]");
  return { what, run };
}

export function runsCommand(
  args: string[],
  out: Out,
  env: Environment = process.env,
) {
  const { what, run } = checkRunsArgs(args);
  const directory = ledgerDirectory(process.cwd(), env);
  if (what === "show" && run) {
    const events = readRun(directory, run);
    if (!events.length) {
      out.error(`No run called "${run}" in ${directory}.`);
      return 1;
    }
    show(run, events, out);
    return 0;
  }
  const runs = readRuns(directory);
  if (what === "report") return (report(runs, out), 0);
  if (!runs.length) out.log(`No runs recorded in ${directory}.`);
  for (const { run: key, events } of runs) {
    const steps = events.filter(
      (event) => event.type === "step.finished",
    ).length;
    const last = events.at(-1)?.at;
    const keys = Object.entries(pinnedKeys(events))
      .map(([name, value]) => `${name} ${value}, `)
      .join("");
    out.log(
      `${key}  ${keys}${steps} steps, ${events.length} events${last ? `, last ${time(last)}` : ""}`,
    );
  }
  return 0;
}
