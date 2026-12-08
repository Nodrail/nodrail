// A job's inputs: saved queries (`queries:` in nodrail.yaml) that
// `nodrail job run` reads before it fills the brief, each named under
// `brief.inputs` and placed with `{{ inputs.<name> }}`. Nothing is built
// in: an input is any saved query, read the way `nodrail runs query`
// reads it, here or in Cloud. What it returned goes into the brief as
// untrusted text, as an event's values do, and the ids of what it showed
// go into the attempt's `run.started` (provenance) and to the brief as
// `{{ inputs.<name>.ids }}`. A job that runs elsewhere (`github-actions`,
// `command`) gets only what may leave this machine (`leavingAnswer`, in
// job-input-reading.ts, with the rendering). Pure: no Node modules.
import { z } from "zod";
import { placeholders } from "./job-brief.ts";
import {
  MAX_LISTED,
  MAX_QUERY_DAYS,
  STEP_SINCE,
  sinceMs,
  type StepQuery,
} from "./step-query.ts";

/** An input's name: what `{{ inputs.<name> }}` says. */
export const JOB_INPUT_NAME = /^[a-z][a-z0-9_]{0,31}$/;
/** A saved query's name, as `queries:` takes it. */
const QUERY_NAME = /^[a-z][a-z0-9_-]{0,62}$/;
export const MAX_JOB_INPUTS = 8;
/** Steps one input lists, at most; Cloud lists at most MAX_LISTED. */
export const MAX_INPUT_LIMIT = 200;
/** One input's text in the brief, at most. */
export const MAX_INPUT_TEXT = 20_000;
/** All inputs' text in one brief, at most. */
export const MAX_INPUTS_TEXT = 60_000;
/** One string of a listed record, at most, before it is cut. */
export const MAX_INPUT_STRING = 2_000;
/** Ids an attempt's `run.started` records per input; past it, the count says. */
export const MAX_PROVENANCE_IDS = 50;

/** Where an input reads: this machine's run ledger, or the control plane. */
export const INPUT_SOURCES = ["local", "cloud"] as const;
export type InputSource = (typeof INPUT_SOURCES)[number];

const DAY_MS = 86_400_000;

/** One input, as `brief.inputs.<name>` declares it. */
export const jobInput = z.strictObject({
  /** A query nodrail.yaml saves under `queries:`. */
  query: z.string().regex(QUERY_NAME, "A saved query's name"),
  /** The newest this many steps it returns are listed in the brief; 0, its rows alone. */
  limit: z.number().int().min(0).max(MAX_INPUT_LIMIT).default(50),
  /** Its window, over the saved query's. */
  since: z
    .string()
    .regex(STEP_SINCE, "A window such as 24h, 7d or 30d")
    .refine((text) => sinceMs(text) <= MAX_QUERY_DAYS * DAY_MS, {
      message: `At most ${MAX_QUERY_DAYS} days`,
    })
    .optional(),
  /** `local` (the default): this machine's run ledger; `cloud`: the control plane. */
  source: z.enum(INPUT_SOURCES).default("local"),
});
export type JobInput = z.output<typeof jobInput>;

/** A job's inputs, by name. */
export const jobInputs = z
  .record(
    z
      .string()
      .regex(
        JOB_INPUT_NAME,
        "Lowercase letters, digits and _, starting with a letter",
      ),
    jobInput,
  )
  .refine((inputs) => Object.keys(inputs).length <= MAX_JOB_INPUTS, {
    message: `At most ${MAX_JOB_INPUTS} inputs`,
  });

/** A job that runs on another machine than the one that reads its inputs. */
export const runsElsewhere = (runsOn: string) => runsOn !== "local";

/**
 * The token `nodrail job run` reads Cloud with for a `source: cloud`
 * input. It is the runner's: the host never gets it, unless the job lists
 * it under `secrets` for the agent's own use. A job's workflow passes the
 * repository secret of this name to `nodrail job run`.
 */
export const CLOUD_INPUT_TOKEN = "NODRAIL_TOKEN";

/** Whether any of a job's inputs reads the control plane. */
export const readsCloud = (job: {
  brief: { inputs?: Record<string, Pick<JobInput, "source">> };
}) =>
  Object.values(job.brief.inputs ?? {}).some(
    (input) => input.source === "cloud",
  );

/**
 * What's wrong with a job's inputs, given the saved queries, whether the
 * project is connected, and where the job runs: each names a saved query;
 * Cloud is read only by a connected project, at most MAX_LISTED steps; and
 * a workflow's job reads Cloud, as its runner starts with an empty ledger.
 */
export function inputProblems(
  job: {
    runs_on: string;
    brief: { inputs?: Record<string, JobInput> };
  },
  queries: Readonly<Record<string, unknown>> | undefined,
  connected: boolean,
) {
  const problems: string[] = [];
  for (const [name, input] of Object.entries(job.brief.inputs ?? {})) {
    if (!queries || !Object.hasOwn(queries, input.query))
      problems.push(
        `Input ${name} reads query ${input.query}, which nodrail.yaml doesn't save under queries:`,
      );
    if (input.source === "cloud" && !connected)
      problems.push(
        `Input ${name} reads Cloud (source: cloud), and this project isn't connected: add connect:, or read this machine's ledger with source: local`,
      );
    if (input.source === "cloud" && input.limit > MAX_LISTED)
      problems.push(
        `Input ${name} lists ${input.limit} steps; Cloud lists at most ${MAX_LISTED}`,
      );
    if (input.source === "local" && job.runs_on === "github-actions")
      problems.push(
        `Input ${name} reads this machine's ledger, and a GitHub Actions runner starts with an empty one: read Cloud with source: cloud`,
      );
  }
  return problems;
}

/** The names `{{ inputs.<name> }}` placeholders use that the job doesn't declare. */
export function undeclaredInputs(
  paths: readonly string[],
  inputs: Readonly<Record<string, unknown>> | undefined,
) {
  return [
    ...new Set(
      paths
        .filter((path) => path.startsWith("inputs."))
        .map((path) => path.split(".")[1]!)
        .filter((name) => !inputs || !Object.hasOwn(inputs, name)),
    ),
  ];
}

/**
 * The saved query an input runs: its window, and as many steps listed as
 * it asks; with a limit of 0, none, only the rows.
 */
export const inputQuery = (
  saved: StepQuery,
  input: Pick<JobInput, "limit" | "since">,
): StepQuery => {
  const { list: _list, ...rest } = saved;
  return {
    ...rest,
    since: input.since ?? saved.since,
    ...(input.limit > 0 ? { list: input.limit } : {}),
  };
};

/** A value as JSON with object keys in order, so the same value is the same text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

const pathsOf = (template: string) => {
  const found = placeholders(template);
  return "paths" in found ? found.paths : [];
};

/**
 * What's wrong with a brief's placeholders and its inputs: the template
 * names only inputs the job declares, and a field, which gives a key its
 * value before any input is read, names none.
 */
export function briefIssues(brief: {
  template: string;
  fields?: Record<string, string>;
  inputs?: Record<string, unknown>;
}): [string[], string][] {
  const issues: [string[], string][] = undeclaredInputs(
    pathsOf(brief.template),
    brief.inputs,
  ).map((name) => [
    ["template"],
    `{{ inputs.${name} }} names no input: declare it under brief.inputs`,
  ]);
  for (const [name, template] of Object.entries(brief.fields ?? {}))
    if (pathsOf(template).some((path) => path.startsWith("inputs.")))
      issues.push([
        ["fields", name],
        "A field gives a key its value before the inputs are read: it can't name an input",
      ]);
  return issues;
}
