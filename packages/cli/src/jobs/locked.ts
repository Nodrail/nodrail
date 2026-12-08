// What `nodrail job run` and `nodrail job report` both read: the job as
// the locked setup declares it, with the locked policy, and its run from
// the event: what started it, its brief, its keys and its name.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { KeyDeclarations } from "@nodrail/sdk";
import type { Environment } from "@nodrail/sdk/ledger";
import {
  BriefError,
  compilePolicies,
  prepareJob,
  type JobOutcome,
  type RenderedInput,
  type SetupJob,
} from "@nodrail/sdk/yaml";
import type { Command } from "../context.ts";
import { CliError, ExitStatus } from "../io.ts";
import { parse } from "yaml";
import { readBounded } from "../read-bounded.ts";
import { frozenPolicy } from "../commands/project.ts";
import { queriesIn } from "../commands/query.ts";
import { triggerOf } from "./runner.ts";

/** An event file is read up to this size. */
const MAX_EVENT_BYTES = 1024 * 1024;

/** The exit code each outcome ends `nodrail job run` with. */
export const OUTCOME_EXIT: Record<JobOutcome, number> = {
  succeeded: 0,
  failed: 1,
  stopped: 1,
  refused: 3,
  not_started: 4,
  timed_out: 124,
};

/** The event a run is started with: an object read from a JSON file, or none. */
function readEvent(command: Command) {
  const file = command.values.event;
  if (file === undefined) return {};
  let bytes: Buffer | null;
  try {
    bytes = readBounded(resolve(command.io.cwd, file), MAX_EVENT_BYTES);
  } catch (error) {
    throw new CliError(
      `The event ${file} can't be read: ${(error as Error).message}`,
    );
  }
  if (bytes === null)
    throw new CliError(`The event ${file} is over ${MAX_EVENT_BYTES} bytes.`);
  let event: unknown;
  try {
    event = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new CliError(`The event ${file} isn't JSON.`);
  }
  if (event === null || typeof event !== "object" || Array.isArray(event))
    throw new CliError(`The event ${file} isn't a JSON object.`);
  return event;
}

/** The job as the locked setup declares it, with the locked policy. */
export function lockedJob(command: Command, name: string) {
  const { io } = command;
  const frozen = frozenPolicy({ root: io.cwd, home: io.home });
  const job = frozen.setup.jobs.find((each) => each.name === name);
  if (!job)
    throw new CliError(
      frozen.setup.jobs.length
        ? `nodrail.yaml declares no job ${name}; it declares ${frozen.setup.jobs.map((each) => each.name).join(", ")}.`
        : `nodrail.yaml declares no jobs; add one under jobs:.`,
    );
  const compiled = compilePolicies([
    { name: "the locked policy", text: frozen.text },
  ]);
  if (!compiled.ok)
    throw new CliError(
      `The locked policy doesn't compile: ${compiled.issues.map((issue) => issue.message).join("; ")}`,
    );
  return {
    job,
    setup: frozen.setup,
    document: compiled.document,
    // From the nodrail.yaml the lock was checked against, as it was read:
    // never one read again, which may have changed since.
    queries: queriesIn(frozen.manifest),
    // Whether it declares checks, which the job's host then gets to run.
    checks: checksIn(frozen.manifest),
  };
}

/** Whether a nodrail.yaml's text declares any check under `checks:`. */
function checksIn(text: string) {
  const checks = (parse(text) as { checks?: unknown } | null)?.checks;
  return (
    checks !== null &&
    typeof checks === "object" &&
    Object.keys(checks as object).length > 0
  );
}

/**
 * What names a run whose job has no fields: random on a machine; in a
 * workflow, its GitHub run attempt, so the job that reports its start
 * and the job that runs it name the same run.
 */
export function runIdOf(env: Environment) {
  const run = env.GITHUB_RUN_ID;
  const attempt = env.GITHUB_RUN_ATTEMPT || "1";
  return env.GITHUB_ACTIONS === "true" &&
    run &&
    /^[0-9]{1,20}$/.test(run) &&
    /^[1-9][0-9]{0,4}$/.test(attempt)
    ? `github-${run}-${attempt}`
    : randomUUID();
}

/** A job that can't be started, before its run is known: exit 4, nothing recorded. */
export const notStarted = (name: string, why: string) =>
  new ExitStatus(
    `Job ${name} wasn't started: ${why}`,
    OUTCOME_EXIT.not_started,
  );

/**
 * Each input as empty: what fills the brief where only the run is named
 * (`nodrail job report`), which reads no input.
 */
const unread = (job: SetupJob): Record<string, RenderedInput> =>
  Object.fromEntries(
    Object.keys(job.brief.inputs ?? {}).map((name) => [
      name,
      { text: "", ids: "", count: 0 },
    ]),
  );

/**
 * What started the run, and the run, its brief and keys from the event and
 * the inputs read (job-inputs.ts); without them, each input is empty.
 */
export function prepare(
  command: Command,
  job: SetupJob,
  keys: KeyDeclarations,
  inputs?: Record<string, RenderedInput>,
) {
  try {
    const event = readEvent(command);
    const trigger = triggerOf(command, job, event);
    const prepared = prepareJob(
      job,
      {
        event,
        job: { name: job.name, trigger },
        inputs: inputs ?? unread(job),
      },
      keys,
      runIdOf(command.io.env),
    );
    return { ...prepared, trigger };
  } catch (error) {
    if (error instanceof BriefError)
      throw notStarted(
        job.name,
        `its brief can't be filled: ${error.message}.`,
      );
    if (error instanceof CliError) throw notStarted(job.name, error.message);
    throw error;
  }
}

export type Prepared = ReturnType<typeof prepare>;
