// `nodrail job run <name>`: runs a declared job, as a person or CI starts
// it (an agent never may: the setup guard refuses nodrail to every agent).
// Only from the locked setup. It fills the brief from the event, names the
// run and gives the job's keys their values, so the keys' run limits apply;
// then, for a `local` job and in a `github-actions` job's workflow, starts
// the host headless where it enforces the locked policy, or, for a
// `command` job, hands the brief to the team's own launcher. It ends what
// it started at the timeout, retries as declared, and records each
// attempt's start and outcome in the run's ledger.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  keysOf,
  type KeyDeclarations,
  type PolicyDocument,
} from "@nodrail/sdk";
import {
  latestStop,
  ledgerDirectory,
  pinKey,
  readRun,
  record,
  releaseAttempt,
  sameAttempt,
  startRefusal,
  withRunLock,
  type Environment,
} from "@nodrail/sdk/ledger";
import {
  BriefError,
  compilePolicies,
  JOB_MARKER,
  JOB_TOKEN,
  JOB_NAME,
  prepareJob,
  type JobOutcome,
  type JobRun,
  type JobTriggerKind,
  type SetupJob,
} from "@nodrail/sdk/yaml";
import type { Command } from "../context.ts";
import { CliError, ExitStatus, UsageError } from "../io.ts";
import { launch } from "../jobs/launch.ts";
import {
  JOB_INFO,
  jobInfo,
  outcomeOf,
  starter,
  triggerOf,
  whyOf,
  withoutToken,
} from "../jobs/runner.ts";
import { readBounded } from "../read-bounded.ts";
import { frozenPolicy } from "./project.ts";
import { hostNotEnforced } from "../setup/enforced.ts";

export const JOB_USAGE =
  "Usage: nodrail job run <name> [--event <file.json>] [--github-event <name>] [--dry-run]";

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

/** A started attempt's deadline: its timeout, the kill's grace and drain, and room. */
const DEADLINE_MARGIN_MS = 60_000;

/** How long a minute of `timeout_minutes` is: tests shorten it, nothing else. */
export const jobClock = { minuteMs: 60_000 };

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
  const compiled = compilePolicies([
    { name: "the locked policy", text: frozen.text },
  ]);
  if (!compiled.ok)
    throw new CliError(
      `The locked policy doesn't compile: ${compiled.issues.map((issue) => issue.message).join("; ")}`,
    );
  return { job, setup: frozen.setup, document: compiled.document };
}

type Here = { cwd: string; env: Environment; run: string };

/** One line in the run's ledger, under its lock. */
function note(here: Here, event: Parameters<typeof record>[2]) {
  const directory = ledgerDirectory(here.cwd, here.env);
  withRunLock(directory, here.run, () => record(directory, here.run, event));
}

/**
 * The job's key values pinned in its run before its host starts, from the
 * `env:` source each key reads first: the run shows them even when the
 * host makes no call, and the hook finds them already pinned.
 */
function pinJobKeys(here: Here, prepared: JobRun, keys: KeyDeclarations) {
  const directory = ledgerDirectory(here.cwd, here.env);
  withRunLock(directory, here.run, () => {
    let events = readRun(directory, here.run);
    for (const [name, value] of Object.entries(prepared.keys)) {
      const entry = pinKey(
        events,
        { name, declaration: keys[name]! },
        { value, source: prepared.sources[name]! },
        new Date().toISOString(),
      );
      if (!entry) continue;
      record(directory, here.run, entry);
      events = [...events, entry];
    }
  });
}

/** Whether the hook refused a call of this attempt for a full run limit. */
function limitedIn(here: Here, of: { invocation: string; attempt: number }) {
  return readRun(ledgerDirectory(here.cwd, here.env), here.run).some(
    (event) => event.type === "run.limited" && sameAttempt(event, of),
  );
}

/** What to say of a run's end. */
function ending(name: string, run: string, outcome: JobOutcome, why: string) {
  const said = outcome.replace("_", " ");
  return `Job ${name} ${said} (run ${run})${why ? `: ${why}` : "."}`;
}

/** A job that can't be started, before its run is known: exit 4, nothing recorded. */
const notStarted = (name: string, why: string) =>
  new ExitStatus(
    `Job ${name} wasn't started: ${why}`,
    OUTCOME_EXIT.not_started,
  );

/** What started the run, and the run, its brief and keys from the event. */
function prepare(command: Command, job: SetupJob, keys: KeyDeclarations) {
  try {
    const event = readEvent(command);
    const trigger = triggerOf(command, job, event);
    const prepared = prepareJob(
      job,
      { event, job: { name: job.name, trigger } },
      keys,
      randomUUID(),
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

/**
 * Why the job can't start here, or null: a missing secret, or a host that
 * doesn't enforce the policy here. A `command` job's host runs on the
 * launcher's side, which nodrail can't check from here.
 */
async function blocker(command: Command, job: SetupJob) {
  const { io } = command;
  const missing = (job.secrets ?? []).filter((secret) => !io.env[secret]);
  if (missing.length)
    return `it needs ${missing.join(", ")}, which ${missing.length > 1 ? "aren't" : "isn't"} set here.`;
  if (job.runs_on === "command") return null;
  return hostNotEnforced(command, io.cwd, job.host);
}

type Prepared = ReturnType<typeof prepare>;

/** What `--dry-run` shows: the run, its command line and env, and the brief. */
function dryRun(
  command: Command,
  job: SetupJob,
  prepared: Prepared,
  env: Record<string, string>,
) {
  const launched = starter(command, job);
  const line = [launched.command, ...launched.args];
  const what = job.runs_on === "command" ? "its command" : `${job.host}`;
  command.print(
    {
      job: job.name,
      run: prepared.run,
      trigger: prepared.trigger,
      runs_on: job.runs_on,
      host: job.host,
      command: line,
      env,
      secrets: job.secrets ?? [],
      brief: prepared.brief,
    },
    () =>
      [
        `Job ${job.name} would run ${what} as run ${prepared.run}, the brief on stdin:`,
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

/**
 * One invocation's lifecycle lines, and its result. Each goes to this
 * machine's ledger only. J3 sends the same events to a connected control
 * plane, from a workflow with the job's OIDC token (`actionsToken`), once
 * a route takes them; here is where they would go out.
 */
function lifecycle(here: Here, job: SetupJob, trigger: JobTriggerKind) {
  const invocation = randomUUID().slice(0, 8);
  // Its session carries it; the run holds only its digest. A launcher's
  // run records none: the token proves a session only to a hook that
  // reads this ledger, and a launcher's host may be anywhere, so it isn't
  // passed on, and no session is the job's (see jobs.md).
  const token = randomBytes(32).toString("hex");
  const digest = createHash("sha256").update(token, "utf8").digest("hex");
  const handsOff = job.runs_on === "command";
  const at = () => new Date().toISOString();
  return {
    invocation,
    token: handsOff ? null : token,
    started: (attempt: number, timeoutMs: number) =>
      note(here, {
        type: "run.started",
        at: at(),
        job: job.name,
        trigger,
        invocation,
        attempt,
        ...(handsOff ? {} : { token: digest }),
        // Past this, nothing runs it: the runner was killed if it didn't end it.
        deadline: new Date(
          Date.now() + timeoutMs + DEADLINE_MARGIN_MS,
        ).toISOString(),
      }),
    finished: (
      attempt: number,
      outcome: JobOutcome,
      exitCode: number | null,
      why: string,
    ) => {
      note(here, {
        type: "run.finished",
        at: at(),
        job: job.name,
        invocation,
        attempt,
        outcome,
        exit_code: exitCode,
      });
      return { outcome, attempts: attempt, exit_code: exitCode, why };
    },
  };
}

type Result = ReturnType<ReturnType<typeof lifecycle>["finished"]>;

async function runJob(command: Command, name: string) {
  const { io, values } = command;
  let locked;
  try {
    locked = lockedJob(command, name);
  } catch (error) {
    if (error instanceof CliError) throw notStarted(name, error.message);
    throw error;
  }
  const { job, setup, document } = locked;
  const keys = keysOf(document);
  const prepared = prepare(command, job, keys);
  const launched = starter(command, job);
  const env = {
    ...prepared.env,
    NODRAIL_RUN: prepared.run,
    [JOB_MARKER]: job.name,
  };
  const handsOff = job.runs_on === "command";
  if (values["dry-run"])
    return dryRun(
      command,
      job,
      prepared,
      handsOff
        ? { ...env, [JOB_INFO]: jobInfo(job, prepared, "<per invocation>") }
        : { ...env, [JOB_TOKEN]: "<random, per invocation>" },
    );
  const here: Here = { cwd: io.cwd, env: io.env, run: prepared.run };
  const runs = lifecycle(here, job, prepared.trigger);
  const passed = runs.token
    ? { [JOB_TOKEN]: runs.token }
    : { [JOB_INFO]: jobInfo(job, prepared, runs.invocation) };
  const blocked = await blocker(command, job);
  const result: Result = blocked
    ? runs.finished(1, "not_started", null, blocked)
    : (pinJobKeys(here, prepared, keys),
      await attempts(command, job, {
        here,
        runs,
        document,
        prepared,
        connected: setup.connect?.decide === "cloud",
        launch: {
          ...launched,
          cwd: io.cwd,
          // A token the session's environment carries from elsewhere
          // isn't this run's: only the one set here is passed on.
          env: { ...withoutToken(io.env), ...env, ...passed },
          stdin: prepared.brief,
          timeoutMs: job.timeout_minutes * jobClock.minuteMs,
          // Machine output keeps stdout to itself: the host's goes to stderr.
          out: (text) => (values.json ? io.writeErr(text) : io.write(text)),
          err: (text) => io.writeErr(text),
        },
      }));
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
    runs: ReturnType<typeof lifecycle>;
    document: PolicyDocument;
    prepared: Prepared;
    connected: boolean;
    launch: Omit<Parameters<typeof launch>[0], "command" | "args"> &
      ReturnType<typeof starter>;
  },
): Promise<Result> {
  const { here, runs } = input;
  const ledger = ledgerDirectory(here.cwd, here.env);
  const last = 1 + (job.retry?.max ?? 0);
  for (let attempt = 1; ; attempt += 1) {
    const stop = latestStop(readRun(ledger, here.run));
    if (stop)
      return runs.finished(
        attempt,
        "stopped",
        null,
        `the run is stopped (${stop.by}): ${stop.reason}. \`nodrail resume ${here.run}\` resumes it`,
      );
    // Connected, the control plane counts the limits; the hook asks it.
    const full = input.connected
      ? null
      : startRefusal(
          input.document,
          { run: here.run, keys: input.prepared.keys },
          { ...here, now: new Date() },
        );
    if (full) return runs.finished(attempt, "refused", null, full);
    runs.started(attempt, input.launch.timeoutMs);
    const ended = await launch(input.launch);
    // It wasn't stopped as it started: a stop now came while it ran.
    const outcome = outcomeOf(ended, {
      stopped: latestStop(readRun(ledger, here.run)) !== null,
      limited: limitedIn(here, { invocation: runs.invocation, attempt }),
      launcher: job.runs_on === "command",
    });
    const why = whyOf(ended, outcome, job);
    const result = runs.finished(attempt, outcome, ended.exitCode, why);
    const again =
      attempt < last &&
      (job.retry?.on as readonly string[] | undefined)?.includes(outcome);
    if (!again) return result;
    // The ended attempt's sessions hold no place the retry needs.
    releaseAttempt(
      here.run,
      { invocation: runs.invocation, attempt },
      { ...here, now: new Date() },
    );
    command.say(
      `Job ${job.name} ${outcome.replace("_", " ")} (attempt ${attempt} of ${last}): ${why}. Trying again.`,
    );
  }
}

export async function jobCommand(command: Command) {
  checkJobArgs(command);
  await runJob(command, command.args[1]!);
}
