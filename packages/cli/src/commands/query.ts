// `nodrail runs query` and MCP `query_steps`: the one read over finished
// steps. Locally it reads this machine's run ledger (no login); with
// `--source cloud` the control plane answers the same query. A saved query
// is a name under `queries:` in nodrail.yaml; flags add to it.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import {
  KEY_NAME,
  KEY_VALUE,
  parseMeasure,
  queriesField,
  stepQuery,
  stepQueryParams,
  type MeasureValue,
  type QueryAnswer,
  type StepQuery,
  type StepQueryInput,
} from "@nodrail/sdk";
import { ledgerDirectory, queryRuns, readRuns } from "@nodrail/sdk/ledger";
import type { NodrailApi } from "../api.ts";
import type { Command, Values } from "../context.ts";
import { table } from "../format.ts";
import { CliError, UsageError } from "../io.ts";
import { policyHere } from "./policy-here.ts";
import { runs } from "./read.ts";
import { AUDIT_USAGE, auditWindow, runsAudit } from "./audit.ts";

/** Flags every command takes, which `runs audit` lets through. */
const AUDIT_GLOBALS = [
  "json",
  "environment",
  "workspace",
  "url",
  "help",
  "version",
];

export const QUERY_USAGE =
  "Usage: nodrail runs query [<saved query>] [--group-by <path|key.name>] [--measure <m>]... [--where <path>=<value>]... (repeat a path for more values) [--agent <name>] [--key <name>=<value>]... [--since <24h|7d|30d>] [--list <1-100>] [--source local|cloud] [--json]";

/** The queries nodrail.yaml in this folder saves, by name. */
export function savedQueries(cwd: string): Record<string, StepQueryInput> {
  let text: string;
  try {
    text = readFileSync(join(cwd, "nodrail.yaml"), "utf8");
  } catch {
    return {};
  }
  return queriesIn(text);
}

/** The queries a nodrail.yaml's text saves, by name. */
export function queriesIn(text: string): Record<string, StepQueryInput> {
  const queries = (parse(text) as { queries?: unknown } | null)?.queries;
  if (queries === undefined) return {};
  const checked = queriesField.safeParse(queries);
  if (!checked.success)
    throw new CliError(
      `nodrail.yaml's queries: ${checked.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
    );
  return checked.data;
}

/** A saved query by name, with what the caller adds over it. */
export function stepQueryOf(
  cwd: string,
  name: string | undefined,
  added: StepQueryInput,
): StepQuery {
  const saved = name === undefined ? {} : savedQueries(cwd)[name];
  if (!saved)
    throw new UsageError(
      `nodrail.yaml declares no query called "${name}" under queries:.`,
    );
  const merged = {
    ...saved,
    ...Object.fromEntries(
      Object.entries(added).filter(([, value]) => value !== undefined),
    ),
    where: { ...saved.where, ...added.where },
    keys: { ...saved.keys, ...added.keys },
  };
  const checked = stepQuery.safeParse(merged);
  if (!checked.success)
    throw new UsageError(
      checked.error.issues
        .map((issue) => `${issue.path.join(".") || "query"}: ${issue.message}`)
        .join("; "),
    );
  return checked.data;
}

const needsGates = (query: StepQuery) =>
  query.measures.some((text) => {
    const kind = parseMeasure(text)?.kind;
    return kind === "first_pass" || kind === "gate_fail_rate";
  });

/** The query over this folder's run ledger, with the locked policy's gates. */
export function localAnswer(
  query: StepQuery,
  local: {
    cwd: string;
    env: Record<string, string | undefined>;
    home?: string;
  },
): QueryAnswer {
  let gates;
  if (needsGates(query)) {
    try {
      const policy = policyHere({
        cwd: local.cwd,
        home: local.home ?? homedir(),
      });
      gates = "gates" in policy ? policy.gates : [];
    } catch (error) {
      throw new CliError(
        `first_pass and gate_fail_rate read the gates of the locked policy in this folder, which can't be read: ${(error as Error).message}`,
      );
    }
  }
  // A run file that can't be read is said and left out, never the whole answer.
  const skipped: string[] = [];
  const runs = readRuns(ledgerDirectory(local.cwd, local.env), (file, why) =>
    skipped.push(`Skipped ${file}: ${why}`),
  );
  const answer = queryRuns(runs, query, { gates });
  return skipped.length
    ? { ...answer, notes: [...(answer.notes ?? []), ...skipped] }
    : answer;
}

/** The same query, answered by the control plane. */
export const cloudAnswer = (api: NodrailApi, query: StepQuery) =>
  api.steps(stepQueryParams(query));

/** `name=value` pairs, every value of each name in order. */
function pairs(flag: string, given: string[] | undefined) {
  const found: Record<string, string[]> = {};
  for (const pair of given ?? []) {
    const at = pair.indexOf("=");
    if (at < 1)
      throw new UsageError(
        `--${flag} takes name=value, not ${JSON.stringify(pair)}.`,
      );
    const name = pair.slice(0, at);
    found[name] = [...(found[name] ?? []), pair.slice(at + 1)];
  }
  return found;
}

function keysOf(values: Values) {
  const keys = Object.fromEntries(
    Object.entries(pairs("key", values.key)).map(([name, given]) => [
      name,
      given.at(-1) ?? "",
    ]),
  );
  for (const [name, value] of Object.entries(keys))
    if (!KEY_NAME.test(name) || !KEY_VALUE.test(value))
      throw new UsageError(
        `--key takes a declared key's name and one of its values, such as --key issue=ENG-123.`,
      );
  return keys;
}

/** The flags as a query, over the saved one if named. */
export function queryFlags(
  cwd: string,
  { args, values }: { args: string[]; values: Values },
) {
  // A value is taken whole, commas and all: repeat --where for more.
  const where = pairs("where", values.where);
  return stepQueryOf(cwd, args[1], {
    agent: values.agent,
    group_by: values["group-by"],
    measures: values.measure,
    since: values.since,
    list: values.list === undefined ? undefined : Number(values.list),
    where,
    keys: keysOf(values),
  });
}

const QUERY_FLAGS = [
  "group-by",
  "measure",
  "where",
  "since",
  "list",
  "source",
] as const;

/**
 * `nodrail runs` lists Cloud's runs; `nodrail runs query` reads finished
 * steps, here or in Cloud, with its own flags.
 */
export function checkRunsArgs({
  args,
  values,
}: {
  args: string[];
  values: Values;
}) {
  if (args.length === 0) {
    for (const flag of QUERY_FLAGS)
      if (values[flag] !== undefined)
        throw new UsageError(`--${flag} goes with \`nodrail runs query\`.`);
    return;
  }
  if (args[0] === "audit") {
    if (args.length > 1) throw new UsageError(AUDIT_USAGE);
    for (const [flag, value] of Object.entries(values))
      if (value !== undefined && !["since", ...AUDIT_GLOBALS].includes(flag))
        throw new UsageError(`\`nodrail runs audit\` doesn't take --${flag}.`);
    auditWindow(values.since);
    return;
  }
  if (args[0] !== "query" || args.length > 2) throw new UsageError(QUERY_USAGE);
  for (const flag of [
    "q",
    "outcome",
    "range",
    "cursor",
    "limit",
    "job",
    "job-outcome",
  ] as const)
    if (values[flag] !== undefined)
      throw new UsageError(`\`nodrail runs query\` doesn't take --${flag}.`);
  if (
    values.source !== undefined &&
    !["local", "cloud"].includes(values.source)
  )
    throw new UsageError("--source takes local or cloud.");
}

const share = (part: number, of: number) =>
  of === 0 ? "—" : `${part}/${of} (${Math.round((part / of) * 100)}%)`;

/** A measure's value, as a person reads it. */
export function shown(value: MeasureValue): string {
  if (value === null) return "—";
  if (typeof value === "number") return String(value);
  if ("held" in value) return share(value.held, value.of);
  if ("merged" in value)
    return value.merged === 0 || value.sum === null
      ? "—"
      : `${Number((value.sum / value.merged).toFixed(6))} (${value.merged} merged)`;
  return share(value.count, value.of);
}

/** What a job's attempt read, as a listed step says it. */
const readText = (inputs: { query: string; count: number }[] | undefined) =>
  (inputs ?? [])
    .map(
      (input) =>
        ` · read ${input.count} step${input.count === 1 ? "" : "s"} from query ${input.query}`,
    )
    .join("");

export function answerText(answer: QueryAnswer) {
  const heading = [answer.group_by ?? "all", ...answer.measures];
  const rows = answer.rows.map((row) => [
    row.group === null ? "(none)" : String(row.group),
    ...answer.measures.map((measure) => shown(row.values[measure] ?? null)),
  ]);
  const lines = [
    `${answer.source} · last ${answer.since}`,
    rows.length ? table([heading, ...rows]) : "No finished steps match.",
  ];
  if (answer.truncated) lines.push("More groups than shown: narrow the query.");
  lines.push(...(answer.notes ?? []));
  for (const { run, step, at, record, job } of answer.steps ?? [])
    lines.push(
      `${at.slice(0, 16).replace("T", " ")}  ${record.agent}${record.revision ? ` (revision ${record.revision.slice(7, 19)})` : ""}  ${record.verdict ?? "no verdict"}  ${run} · ${step}${job ? ` · job ${job.job} ${job.outcome.replace("_", " ")}${readText(job.inputs)}` : ""}`,
      // As JSON, so a line break an agent wrote can't pass for another line.
      ...Object.entries(record.value ?? {}).map(
        ([name, value]) => `    ${name}: ${JSON.stringify(value)}`,
      ),
    );
  return lines.join("\n");
}

export async function runQuery(command: Command) {
  const query = queryFlags(command.io.cwd, command);
  const answer =
    command.values.source === "cloud"
      ? await cloudAnswer(await command.api(), query)
      : localAnswer(query, {
          cwd: command.io.cwd,
          env: command.io.env,
          home: command.io.home,
        });
  command.print(answer, () => answerText(answer));
}

/** `nodrail runs`: Cloud's runs, or with `query` the step query. */
export const runsEntry = (listing: string[]) => ({
  run: (command: Command) =>
    command.args[0] === "query"
      ? runQuery(command)
      : command.args[0] === "audit"
        ? runsAudit(command)
        : runs(command),
  options: [...listing, ...QUERY_FLAGS],
  validate: checkRunsArgs,
});
