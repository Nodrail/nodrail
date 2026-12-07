// `nodrail job run <name>`: runs a declared job on this machine, as a person
// or CI starts it (an agent never may: the setup guard refuses nodrail to
// every agent). Only from the locked setup, only where the host enforces
// the locked policy. It fills the brief from the event, names the run and
// gives the job's keys their values, so the keys' run limits apply; starts
// the host headless; ends it at the timeout; retries as declared; and
// records each attempt's start and outcome in the run's ledger.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  countedLocally,
  keysOf,
  limitCount,
  limitPer,
  runLimitsOf,
  type KeyDeclarations,
  type KeyValues,
  type PolicyDocument,
} from "@nodrail/sdk";
import {
  latestStop,
  ledgerDirectory,
  listLeases,
  nodrailDirectory,
  readRun,
  record,
  withRunLock,
  type Environment,
} from "@nodrail/sdk/ledger";
import {
  BriefError,
  compilePolicies,
  JOB_NAME,
  prepareJob,
  triggerKind,
  type JobOutcome,
  type JobRun,
  type SetupJob,
} from "@nodrail/sdk/yaml";
import type { Command } from "../context.ts";
import { CliError, ExitStatus, UsageError } from "../io.ts";
import { launch, hostCommand, type Attempt } from "../jobs/launch.ts";
import { readBounded } from "../read-bounded.ts";
import { frozenPolicy } from "./project.ts";
import { hostNotEnforced } from "../setup/enforced.ts";

export const JOB_USAGE =
  "Usage: nodrail job run <name> [--event <file.json>] [--dry-run]";

/** An event file is read up to this size. */
const MAX_EVENT_BYTES = 1024 * 1024;

/** The exit code each outcome ends `nodrail job run` with. */
export const OUTCOME_EXIT: Record<JobOutcome, number> = {
  succeeded: 0,
  failed: 1,
  stopped: 1,
  refused: 2,
  timed_out: 124,
};

export function checkJobArgs({ args }: { args: string[] }) {
  const [action, name, ...rest] = args;
  if (action !== "run" || name === undefined || rest.length > 0)
    throw new UsageError(JOB_USAGE);
  if (!JOB_NAME.test(name))
    throw new UsageError(`${JSON.stringify(name)} isn't a job's name.`);
}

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
function lockedJob(command: Command, name: string) {
  const { io } = command;
  const frozen = frozenPolicy({ root: io.cwd, home: io.home });
  const job = frozen.setup.jobs.find((each) => each.name === name);
  if (!job)
    throw new CliError(
      frozen.setup.jobs.length
        ? `nodrail.yaml declares no job ${name}; it declares ${frozen.setup.jobs.map((each) => each.name).join(", ")}.`
        : `nodrail.yaml declares no jobs; add one under jobs:.`,
    );
  if (job.runs_on !== "local")
    throw new CliError(
      `Job ${name} runs on ${job.runs_on}; this nodrail runs only runs_on: local jobs.`,
    );
  if (!job.on.some((each) => triggerKind(each) === "manual"))
    throw new CliError(
      `Job ${name} has no manual trigger, so nodrail job run doesn't start it; add - manual: {} to its on.`,
    );
  const compiled = compilePolicies([
    { name: "the locked policy", text: frozen.text },
  ]);
  if (!compiled.ok)
    throw new CliError(
      `The locked policy doesn't compile: ${compiled.issues.map((issue) => issue.message).join("; ")}`,
    );
  return { job, setup: frozen.setup, document: compiled.document };
}

type Here = {
  cwd: string;
  env: Environment;
  run: string;
  /** When this command started: sessions it started on its run are its own. */
  since: string;
};

/**
 * The first run limit this machine counts that a new session with these
 * key values would find full, said as a refusal; null when none is. The
 * same reading the hook makes, from the same lease store, read only: the
 * hook still decides every call, so two starts at once are still held to
 * the limit. Sessions this command started on its run are its own retries.
 */
function fullLimit(document: PolicyDocument, keys: KeyValues, here: Here) {
  const ledger = ledgerDirectory(here.cwd, here.env);
  const stopped = (run: string) => {
    try {
      return latestStop(readRun(ledger, run)) !== null;
    } catch {
      return false;
    }
  };
  const now = new Date();
  for (const limit of runLimitsOf(document)) {
    const key = limitPer(limit)?.key;
    const value = key === undefined ? undefined : keys[key];
    if (
      value === undefined ||
      limit.mode === "warn" ||
      !countedLocally(limit) ||
      limitCount(limit) !== "sessions"
    )
      continue;
    const leases = listLeases(nodrailDirectory(here.cwd, here.env), now, {
      limit: limit.id,
      value,
    }).filter(
      (lease) =>
        !lease.expired &&
        lease.holds === "session" &&
        !(lease.run === here.run && lease.started_at >= here.since) &&
        !stopped(lease.run),
    );
    // A session holds one place, however many leases it has on the value.
    const holders = leases.filter(
      (lease, at) =>
        leases.findIndex((each) => each.session === lease.session) === at,
    );
    if (holders.length >= limit.max)
      return `Run limit ${limit.id} allows ${limit.max} live session${limit.max === 1 ? "" : "s"} with key ${key} ${value}, and run ${holders[0]!.run} holds one (session ${holders[0]!.session}). If that session has ended, \`nodrail leases release ${holders[0]!.session} --confirm-ended\` frees it.`;
  }
  return null;
}

/** One line in the run's ledger, under its lock. */
function note(here: Here, event: Parameters<typeof record>[2]) {
  const directory = ledgerDirectory(here.cwd, here.env);
  withRunLock(directory, here.run, () => record(directory, here.run, event));
}

const outcomeOf = (attempt: Attempt, stopped: boolean): JobOutcome =>
  attempt.timedOut
    ? "timed_out"
    : attempt.interrupted || stopped
      ? "stopped"
      : attempt.exitCode === 0
        ? "succeeded"
        : "failed";

/** Why an attempt ended as it did, for a person. */
function whyOf(ended: Attempt, outcome: JobOutcome, minutes: number) {
  if (ended.error) return ended.error;
  if (outcome === "timed_out")
    return `it ran past ${minutes} min and was ended`;
  if (outcome === "failed")
    return `the host exited with ${ended.exitCode ?? "a signal"}`;
  if (outcome === "stopped")
    return ended.interrupted
      ? "interrupted, so the host was ended"
      : "the run was stopped while it ran";
  return "";
}

/** What to say of a run's end. */
function ending(name: string, run: string, outcome: JobOutcome, why: string) {
  const said = outcome.replace("_", " ");
  return `Job ${name} ${said} (run ${run})${why ? `: ${why}` : "."}`;
}

/** The run, its brief and keys from the event; refused when a secret is missing. */
function prepare(command: Command, job: SetupJob, keys: KeyDeclarations) {
  const { io } = command;
  let prepared;
  try {
    prepared = prepareJob(
      job,
      { event: readEvent(command), job: { name: job.name, trigger: "manual" } },
      keys,
      randomUUID(),
    );
  } catch (error) {
    if (error instanceof BriefError)
      throw new CliError(
        `Job ${job.name}'s brief can't be filled: ${error.message}.`,
      );
    throw error;
  }
  const missing = (job.secrets ?? []).filter((secret) => !io.env[secret]);
  if (missing.length)
    throw new CliError(
      `Job ${job.name} needs ${missing.join(", ")}, which ${missing.length > 1 ? "aren't" : "isn't"} set here.`,
    );
  return prepared;
}

/** What `--dry-run` shows: the run, its command line and env, and the brief. */
function dryRun(
  command: Command,
  job: SetupJob,
  prepared: JobRun,
  env: Record<string, string>,
) {
  const launched = hostCommand(job.host);
  const line = [launched.command, ...launched.args];
  command.print(
    {
      job: job.name,
      run: prepared.run,
      host: job.host,
      command: line,
      env,
      secrets: job.secrets ?? [],
      brief: prepared.brief,
    },
    () =>
      [
        `Job ${job.name} would run ${job.host} as run ${prepared.run}, the brief on stdin:`,
        `  ${line.join(" ")}`,
        ...Object.entries(env).map(([name, value]) => `  ${name}=${value}`),
        ...(job.secrets?.length
          ? [`  secrets passed by name: ${job.secrets.join(", ")}`]
          : []),
        "",
        prepared.brief,
      ].join("\n"),
  );
}

async function runJob(command: Command, name: string) {
  const { io, values } = command;
  const { job, setup, document } = lockedJob(command, name);
  const prepared = prepare(command, job, keysOf(document));
  const launched = hostCommand(job.host);
  const env = { ...prepared.env, NODRAIL_RUN: prepared.run };
  if (values["dry-run"]) return dryRun(command, job, prepared, env);
  const inactive = await hostNotEnforced(command, io.cwd, job.host);
  if (inactive) throw new CliError(`Job ${name} wasn't started: ${inactive}`);
  const here: Here = {
    cwd: io.cwd,
    env: io.env,
    run: prepared.run,
    since: new Date().toISOString(),
  };
  const result = await attempts(command, job, {
    here,
    document,
    keys: prepared.keys,
    connected: setup.connect?.decide === "cloud",
    launch: {
      ...launched,
      cwd: io.cwd,
      env: { ...io.env, ...env },
      stdin: prepared.brief,
      timeoutMs: job.timeout_minutes * 60_000,
      // Machine output keeps stdout to itself: the host's goes to stderr.
      out: (text) => (values.json ? io.writeErr(text) : io.write(text)),
      err: (text) => io.writeErr(text),
    },
  });
  if (values.json)
    io.out(
      JSON.stringify({ job: name, run: prepared.run, ...result }, null, 2),
    );
  if (result.outcome === "succeeded")
    return command.say(ending(name, prepared.run, "succeeded", ""));
  throw new ExitStatus(
    ending(name, prepared.run, result.outcome, result.why),
    OUTCOME_EXIT[result.outcome],
  );
}

/** Each attempt, until one ends in an outcome the job doesn't retry. */
async function attempts(
  command: Command,
  job: SetupJob,
  input: {
    here: Here;
    document: PolicyDocument;
    keys: KeyValues;
    connected: boolean;
    launch: Omit<Parameters<typeof launch>[0], "command" | "args"> &
      ReturnType<typeof hostCommand>;
  },
) {
  const { here } = input;
  const last = 1 + (job.retry?.max ?? 0);
  const finished = (
    attempt: number,
    outcome: JobOutcome,
    exitCode: number | null,
    why: string,
  ) => {
    note(here, {
      type: "run.finished",
      at: new Date().toISOString(),
      job: job.name,
      attempt,
      outcome,
      exit_code: exitCode,
    });
    return { outcome, attempts: attempt, exit_code: exitCode, why };
  };
  for (let attempt = 1; ; attempt += 1) {
    const ledger = ledgerDirectory(here.cwd, here.env);
    const stop = latestStop(readRun(ledger, here.run));
    if (stop)
      return finished(
        attempt,
        "stopped",
        null,
        `the run is stopped (${stop.by}): ${stop.reason}. \`nodrail resume ${here.run}\` resumes it`,
      );
    // Connected, the control plane counts the limits; the hook asks it.
    const full = input.connected
      ? null
      : fullLimit(input.document, input.keys, here);
    if (full) return finished(attempt, "refused", null, full);
    note(here, {
      type: "run.started",
      at: new Date().toISOString(),
      job: job.name,
      trigger: "manual",
      attempt,
    });
    const ended = await launch(input.launch);
    // It wasn't stopped as it started: a stop now came while it ran.
    const outcome = outcomeOf(
      ended,
      latestStop(readRun(ledger, here.run)) !== null,
    );
    const why = whyOf(ended, outcome, job.timeout_minutes);
    const result = finished(attempt, outcome, ended.exitCode, why);
    const again =
      attempt < last &&
      (job.retry?.on as readonly string[] | undefined)?.includes(outcome);
    if (!again) return result;
    command.say(
      `Job ${job.name} ${outcome.replace("_", " ")} (attempt ${attempt} of ${last}): ${why}. Trying again.`,
    );
  }
}

export async function jobCommand(command: Command) {
  checkJobArgs(command);
  await runJob(command, command.args[1]!);
}
