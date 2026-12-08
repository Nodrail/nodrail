import type { Query, RunStop } from "../api.ts";
import type { Command, Values } from "../context.ts";
import { activityTable, runsTable, table } from "../format.ts";
import { CliError, UsageError } from "../io.ts";
import { noArgs, requireArg } from "./auth.ts";
import { z } from "zod";
import { KEY_NAME, KEY_VALUE } from "@nodrail/sdk";

const filtersOf = (values: Values, names: (keyof Values)[]): Query =>
  Object.fromEntries(
    names
      .filter((name) => values[name] !== undefined)
      .map((name) => [name, String(values[name])]),
  );

/**
 * `--key name=value`, each as the `key.<name>=value` filter the API takes.
 * A name or value a key can't have is refused here, not sent.
 */
export function keyFilters(values: Values): Query {
  const filters: Query = {};
  for (const pair of (values.key as string[] | undefined) ?? []) {
    const at = pair.indexOf("=");
    const name = at < 0 ? "" : pair.slice(0, at);
    const value = at < 0 ? "" : pair.slice(at + 1);
    if (!KEY_NAME.test(name) || !KEY_VALUE.test(value))
      throw new UsageError(
        `--key takes name=value, a declared key's name and one of its values, such as --key issue=ENG-123; not ${JSON.stringify(pair)}.`,
      );
    filters[`key.${name}`] = value;
  }
  return filters;
}

/** `--job` and `--job-outcome`, as the API names them. */
const jobFilters = (values: Values): Query => ({
  ...(values.job !== undefined ? { job: String(values.job) } : {}),
  ...(values["job-outcome"] !== undefined
    ? { job_outcome: String(values["job-outcome"]) }
    : {}),
});

const more = (cursor: string | null) =>
  cursor ? `\nMore: --cursor ${cursor}` : "";

export async function activity(command: Command) {
  noArgs(command);
  const page = await (
    await command.api()
  ).activity(
    filtersOf(command.values, [
      "q",
      "agent",
      "outcome",
      "kind",
      "range",
      "run",
      "limit",
      "cursor",
    ]),
  );
  command.print(page, () => activityTable(page.items) + more(page.next_cursor));
}

export async function runs(command: Command) {
  noArgs(command);
  const page = await (
    await command.api()
  ).runs({
    ...filtersOf(command.values, [
      "q",
      "agent",
      "outcome",
      "range",
      "limit",
      "cursor",
    ]),
    ...jobFilters(command.values),
    ...keyFilters(command.values),
  });
  command.print(page, () => runsTable(page.items) + more(page.next_cursor));
}

type TimelineEntry = {
  kind: string;
  at: string;
  step?: { agent: string; step_key: string; verdict: string | null };
  action?: {
    tool_key: string;
    operation_key: string;
    resource: string;
    evaluation: string;
  };
};

function entryText(entry: TimelineEntry) {
  if (entry.action)
    return `${entry.action.tool_key}.${entry.action.operation_key} ${entry.action.resource} · ${entry.action.evaluation}`;
  const step = entry.step;
  if (!step) return "";
  const verdict = step.verdict ? ` · ${step.verdict}` : "";
  return `${step.agent} step ${step.step_key}${entry.kind === "finished" ? verdict : ""}`;
}

/** Who stopped a run, when and why: its calls are denied until it is resumed. */
function stopLine({ at, by, reason }: RunStop) {
  const who = by.kind === "guard" ? `guard ${by.guard}` : by.name;
  return `Stopped by ${who} at ${at}: ${reason}`;
}

export async function run(command: Command) {
  const id = requireArg(command, "the run's ID");
  const found = await (await command.api()).run(id);
  command.print(found, () =>
    [
      `Run ${found.key} (${found.id}) · ${found.stop ? "stopped" : found.status}`,
      ...(found.stop ? [stopLine(found.stop)] : []),
      `${found.steps} steps, ${found.actions} actions`,
      "",
      table(
        (found.timeline as TimelineEntry[]).map((entry) => [
          entry.at,
          entry.kind,
          entryText(entry),
        ]),
      ),
    ].join("\n"),
  );
}

const insightDays = z.enum(["7", "30", "90"]);
const count = z.number().int().nonnegative();
const insightCounts = z.object({
  days: count.positive(),
  decisions: z.object({
    actions: count,
    allowed: count,
    denied: count,
    no_rule: count,
  }),
});

export function parseInsightDays({ days: value }: Values) {
  const days = insightDays.optional().safeParse(value);
  if (!days.success) throw new UsageError("Use --days 7, 30 or 90.");
  return days.data === undefined ? undefined : Number(days.data);
}

export async function insights(command: Command) {
  const days = parseInsightDays(command.values);
  const data = await (await command.api()).insights(days);
  const summary = insightCounts.safeParse(data);
  if (!summary.success)
    throw new CliError(
      "The control plane returned an unrecognized Insights response.",
    );
  command.print(data, () => {
    const d = summary.data.decisions;
    return [
      `Last ${summary.data.days} days`,
      `Actions ${d.actions}: ${d.allowed} allowed, ${d.denied} denied (${d.no_rule} because no rule covered them).`,
    ].join("\n");
  });
}
