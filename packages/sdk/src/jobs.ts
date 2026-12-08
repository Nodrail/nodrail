// Jobs: work a project declares to start on its own (`jobs:` in
// nodrail.yaml). A job says when it starts, who works (an agent or the
// team), with what brief, where it runs and within what bounds; its
// concurrency is the declared keys' run limits, fed by the brief's fields.
// What is wrong with a job against the rest of the setup, what plan says
// of it, and what one run of it is: its brief, its key values and its run.
import { keySourceOf, keyValueOf, matchesPattern } from "./keys.ts";
import type { KeyDeclarations, KeyValues } from "./keys.ts";
import { BriefError, renderBrief, type BriefScope } from "./job-brief.ts";
import { triggerKind } from "./project-manifest.ts";
import type { ProjectSetup, SetupJob } from "./project-resources.ts";

export {
  BriefError,
  JOB_MARKER,
  JOB_NAME,
  JOB_OUTCOMES,
  JOB_TOKEN,
  JOB_TRIGGERS,
  MAX_BRIEF,
  MAX_BRIEF_VALUE,
  briefText,
  jobSession,
  placeholders,
  renderBrief,
  type BriefScope,
  type JobOutcome,
  type JobTriggerKind,
} from "./job-brief.ts";

/** Run keys are at most this long, as runs take them. */
const MAX_RUN_KEY = 200;

/**
 * What's wrong with a job, given the setup: who it names, and the host.
 * A job's session starts as the host was set up, as the started team's
 * entry, which the hook judges it as, or as no agent when no team is
 * started; so an agent is that entry, and a team is the started one.
 */
export function jobProblems(job: SetupJob, setup: ProjectSetup) {
  const problems: string[] = [];
  const started = setup.team;
  if (job.agent !== undefined) {
    if (!setup.agents.some((agent) => agent.name === job.agent))
      problems.push(`No Agent named ${job.agent}`);
    else if (started === null)
      problems.push(
        `A job's session starts as the started team's entry, and this project starts no team: declare a Team with entry: ${job.agent}`,
      );
    else if (started.entry !== job.agent)
      problems.push(
        `A job's session starts as the entry of team ${started.name}${started.entry ? ` (${started.entry})` : ", which has none"}, not ${job.agent}: name team: ${started.name}, or make ${job.agent} its entry`,
      );
  }
  if (job.team !== undefined) {
    if (!setup.teams.some((team) => team.name === job.team))
      problems.push(`No Team named ${job.team}`);
    else if (started === null || started.name !== job.team)
      problems.push(
        `Team ${job.team} isn't the team this project starts${started ? ` (${started.name})` : ""}; a job runs the started team`,
      );
  }
  if (!setup.runtimes.includes(job.host))
    problems.push(
      `Its host ${job.host} isn't one this project sets up; add it to runtimes`,
    );
  return problems;
}

/**
 * Why a field can't feed its key, or null: it names a declared key whose
 * first source is `env:`, so the value the job sets wins over any other
 * source, as the hook ranks them.
 */
function fieldProblem(
  name: string,
  keys: Readonly<KeyDeclarations> | undefined,
) {
  const declared = keys && Object.hasOwn(keys, name) ? keys[name] : undefined;
  if (!declared)
    return `Field ${name} names no declared key; declare it under keys:`;
  const first = declared.from[0];
  if (first !== undefined && envSources([first]).length) return null;
  const variable = envSources(declared.from)[0];
  return variable
    ? `Key ${name} reads ${first} before env:${variable}, so the job's value could lose to it; move env:${variable} first in its from`
    : `Key ${name} reads no env: source, so a job can't give it a value; add env:<VARIABLE> first in its from`;
}

/**
 * What's wrong with a job's brief fields, given the declared keys: each
 * field names a key, which reads an `env:` source the job can set.
 */
export const jobKeyProblems = (
  job: SetupJob,
  keys: Readonly<KeyDeclarations> | undefined,
) =>
  Object.keys(job.brief.fields ?? {}).flatMap(
    (name) => fieldProblem(name, keys) ?? [],
  );

const envSources = (from: readonly string[]) =>
  from.flatMap((text) => {
    const source = keySourceOf(text);
    return "problem" in source || source.kind !== "env" ? [] : [source.name];
  });

/** What plan says of each job this version of nodrail doesn't run here. */
export function jobNotes(jobs: readonly SetupJob[]) {
  return jobs.flatMap((job) => {
    if (job.runs_on !== "local")
      return [
        `Job ${job.name} runs on ${job.runs_on}, which this nodrail doesn't set up yet; nodrail job run refuses it.`,
      ];
    const remote = [
      ...new Set(job.on.map(triggerKind).filter((kind) => kind !== "manual")),
    ];
    return remote.map(
      (kind) =>
        `Job ${job.name}: its ${kind} trigger needs runs_on: github-actions; here only nodrail job run starts it.`,
    );
  });
}

/** One run of a job, ready to launch. */
export type JobRun = {
  /** The run it records in and the hook names: `job:<name>:<values or id>`. */
  run: string;
  brief: string;
  /** Each field's key and value. */
  keys: KeyValues;
  /** The source each key's value comes from, as declared (`env:NODRAIL_ISSUE`). */
  sources: Record<string, string>;
  /** The environment that gives each key its value. */
  env: Record<string, string>;
};

/**
 * A job's brief and key values from its event, and its run: named by the
 * key values in field order, so runs of one job on one value share a
 * history, or else by `id`, never by a time. Throws a BriefError naming
 * what can't be filled or isn't a value for its key.
 */
export function prepareJob(
  job: SetupJob,
  scope: BriefScope,
  keys: Readonly<KeyDeclarations> | undefined,
  id: string,
): JobRun {
  const brief = renderBrief(job.brief.template, scope);
  const values: KeyValues = {};
  const sources: Record<string, string> = {};
  const env: Record<string, string> = {};
  for (const [name, template] of Object.entries(job.brief.fields ?? {})) {
    const problem = fieldProblem(name, keys);
    if (problem) throw new BriefError(problem);
    const declared = keys![name]!;
    const [variable] = envSources(declared.from.slice(0, 1)) as [string];
    const text = renderBrief(template, scope).trim();
    const value = keyValueOf(text);
    if (value === null || !matchesPattern(value, declared.pattern))
      throw new BriefError(
        `Field ${name} is ${JSON.stringify(text.slice(0, 80))}, not a value for key ${name} (a letter or digit, then letters, digits and _ . : # @ + -, at most 128 characters${declared.pattern ? `, matching ${declared.pattern}` : ""})`,
      );
    // The run is named by the values joined with ':'; one can't hold it.
    if (value.includes(":"))
      throw new BriefError(
        `Field ${name} is ${JSON.stringify(value)}; a job's field value can't hold ':', which separates them in its run`,
      );
    values[name] = value;
    sources[name] = declared.from[0]!;
    env[variable] = value;
  }
  const named = Object.values(values);
  const run = `job:${job.name}:${named.length ? named.join(":") : id}`;
  if (run.length > MAX_RUN_KEY)
    throw new BriefError(
      `The run ${run.slice(0, 60)}… is longer than ${MAX_RUN_KEY} characters; give the job fewer fields`,
    );
  return { run, brief, keys: values, sources, env };
}
