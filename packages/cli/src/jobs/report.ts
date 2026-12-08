// A connected project's job lifecycle in its control plane (J3): each
// attempt starting and ending, never the brief, the event, the
// environment or a secret.
//
// - On a machine (a `local` or `command` job, or any job run by hand),
//   `nodrail job run` sends it where the hook's steps go: the hook's queue
//   for this connection, sent with the host's credential, in the form the
//   control plane reads (`run.lifecycle`): one that doesn't read it is
//   sent nothing.
// - For a `github-actions` job, the workflow's own reporting jobs send it,
//   each with its OIDC token, never the job that runs the agent, which
//   gets no OIDC token: `nodrail job report started` in a job before it,
//   `nodrail job report finished` in a job after it, with GitHub's result
//   for it (`POST /api/v1/runs/lifecycle`).
//
// Reporting never changes the job: a failure is said on stderr.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
  lifecycleItem,
  lifecycleReporter,
  readRun,
  ledgerDirectory,
  reportedKeys,
  type JobRunner,
} from "@nodrail/sdk/ledger";
import { keysOf, type PolicyDocument } from "@nodrail/sdk";
import {
  DEFAULT_CONTROL_PLANE_URL,
  JOB_NAME,
  workflowMinutes,
  type JobOutcome,
  type JobTriggerKind,
  type ProjectSetup,
  type SetupJob,
} from "@nodrail/sdk/yaml";
import { isUuid } from "../api.ts";
import type { Command } from "../context.ts";
import { CliError, UsageError, type Io } from "../io.ts";
import { CONNECT_FILE } from "../setup/connect.ts";
import {
  actionsToken,
  refusedText,
  type Refusal,
} from "../commands/ci-submit.ts";
import { lockedJob, prepare } from "./locked.ts";

/** The run event `nodrail job run` records, which the control plane takes too. */
export type LifecycleEvent = Parameters<typeof lifecycleItem>[1];

/** Sends a job's attempts as they start and end; `settled` before exiting. */
export type JobReporter = {
  report: (event: LifecycleEvent) => void;
  settled: () => Promise<void>;
};

/** How long one request may take, and how many tries an event gets. */
const REQUEST_MS = 10_000;
const TRIES = 3;

type Attempted = {
  job: SetupJob;
  run: string;
  trigger: JobTriggerKind;
  document: PolicyDocument;
};

/** Whether this runs inside a `github-actions` job's own workflow. */
const inWorkflow = (io: Io, job: SetupJob) =>
  job.runs_on === "github-actions" && io.env.GITHUB_ACTIONS === "true";

const warner = (io: Io, job: string) => (why: string) =>
  io.err(
    `nodrail: job ${job}'s lifecycle isn't sent to the control plane: ${why}`,
  );

/**
 * The reporter `nodrail job run` sends each attempt with, in a project
 * connected with `decide: cloud`; null when it isn't, in a job's workflow
 * (its reporting jobs send it), or when reporting can't start here (said
 * on stderr).
 */
export async function jobReporter(
  command: Command,
  setup: Pick<ProjectSetup, "connect">,
  attempted: Attempted,
): Promise<JobReporter | null> {
  const { io } = command;
  if (setup.connect?.decide !== "cloud" || inWorkflow(io, attempted.job))
    return null;
  const warn = warner(io, attempted.job.name);
  try {
    return await hostReporter(io, attempted, warn);
  } catch (error) {
    warn(`${(error as Error).message}.`);
    return null;
  }
}

/** Through the hook's queue, with the host's credential. */
async function hostReporter(
  io: Io,
  attempted: Attempted,
  warn: (why: string) => void,
): Promise<JobReporter | null> {
  const reporter = await lifecycleReporter({
    file: join(io.cwd, CONNECT_FILE),
    home: io.home,
    env: io.env,
    fetch: io.fetch,
    warn: (why) => warn(`${why}.`),
  });
  if (!reporter) return null;
  const runner: JobRunner = attempted.job.runs_on;
  return {
    report: (event) => {
      // Whatever goes wrong here (the queue can't be written, the run
      // can't be read) is said, never thrown into the job.
      try {
        // Only the keys declared `share: cloud`, as the hook sends them.
        const keys = reportedKeys(
          readRun(ledgerDirectory(io.cwd, io.env), attempted.run),
          attempted.document,
        );
        const item = lifecycleItem(attempted.run, event, {
          runner,
          trigger: attempted.trigger,
          keys,
        });
        if (item) reporter.report(item);
      } catch (error) {
        warn(`${(error as Error).message}.`);
      }
    },
    settled: () =>
      reporter.settled().catch((error: Error) => warn(`${error.message}.`)),
  };
}

/** Where a workflow's report goes: the control plane, workspace, environment. */
type Destination = { url: string; workspace: string; environment: string };

/**
 * Posts one event with a fresh OIDC token, retrying when the token or the
 * control plane can't be had: true once it is kept. A refusal is said, not
 * retried.
 */
async function postEvent(
  io: Io,
  to: Destination,
  body: object,
  warn: (why: string) => void,
) {
  const fetcher = io.fetch ?? fetch;
  const text = JSON.stringify({
    workspace: to.workspace,
    environment: to.environment,
    ...body,
  });
  let last = "";
  for (let tries = 1; tries <= TRIES; tries += 1) {
    try {
      // A token is good for one body: a retry asks again.
      const jwt = await actionsToken(
        io,
        `${to.url}/w/${to.workspace}`,
        fetcher,
        REQUEST_MS,
      );
      const response = await fetcher(`${to.url}/api/v1/runs/lifecycle`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${jwt}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: text,
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_MS),
      });
      if (response.ok) return true;
      if (response.status < 500 && response.status !== 429) {
        warn(
          refusedText(
            "the event",
            response.status,
            (await response.json().catch(() => null)) as Refusal | null,
          ).replace(/^nodrail: /, ""),
        );
        return false;
      }
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = (error as Error).message;
    }
    if (tries < TRIES) await io.sleep(1000 * tries);
  }
  warn(`the control plane wasn't reached (${last}).`);
  return false;
}

/**
 * Sets this step's outputs, which the workflow's later jobs read. A file
 * that can't be written is said, never thrown into the job.
 */
function setOutputs(
  io: Io,
  outputs: Record<string, string>,
  warn: (why: string) => void,
) {
  const file = io.env.GITHUB_OUTPUT;
  if (!file) return;
  try {
    appendFileSync(
      file,
      Object.entries(outputs)
        .map(([name, value]) => `${name}=${value.replace(/[\r\n]/g, "")}\n`)
        .join(""),
    );
  } catch (error) {
    warn(`its outputs weren't written (${(error as Error).message}).`);
  }
}

/** The workspace's id, which the token's audience names. */
function workspaceOf(io: Io) {
  const workspace = io.env.NODRAIL_WORKSPACE;
  if (!workspace || !isUuid(workspace))
    throw new CliError(
      "set the repository variable NODRAIL_WORKSPACE to the workspace's id (a UUID), which the workflow passes on",
    );
  return workspace;
}

/** Runs only in a `github-actions` job's workflow. */
function inWorkflowOnly(io: Io, name: string) {
  if (io.env.GITHUB_ACTIONS !== "true")
    throw new UsageError(
      `nodrail job report runs in job ${name}'s workflow, where nodrail apply writes it.`,
    );
}

/**
 * A started attempt's end at the latest: twice the workflow job's timeout,
 * as the agent's job can wait behind the run's concurrency group for as
 * long as the one before it runs, and room; never past the control
 * plane's 48 hours.
 */
const DEADLINE_MARGIN_MS = 15 * 60_000;
const DEADLINE_CAP_MS = 48 * 3_600_000;
export const startDeadlineMs = (job: SetupJob) =>
  Math.min(
    2 * workflowMinutes(job) * 60_000 + DEADLINE_MARGIN_MS,
    DEADLINE_CAP_MS,
  );

/** An exit code the control plane takes as a hint: an integer within ±1024. */
export const exitCodeHint = (value: string | undefined) =>
  value && /^-?[0-9]{1,4}$/.test(value) && Math.abs(Number(value)) <= 1024
    ? Number(value)
    : undefined;

/**
 * `nodrail job report started <name>`, in the workflow's job before the
 * one that runs the agent: names the run as `nodrail job run` will from
 * the locked setup and the event, sends its start, and sets the outputs
 * the job after it reads (`run`, `trigger`, `url`, `environment`). An
 * event that starts no trigger of the job reports nothing.
 */
async function reportStarted(command: Command, name: string) {
  const { io } = command;
  inWorkflowOnly(io, name);
  const warn = warner(io, name);
  let locked;
  try {
    locked = lockedJob(command, name);
  } catch (error) {
    return warn(`${(error as Error).message}`);
  }
  const { job, setup, document } = locked;
  const connect = setup.connect;
  if (job.runs_on !== "github-actions" || connect?.decide !== "cloud")
    return command.say(
      `Job ${name}'s lifecycle isn't reported: it isn't a github-actions job of a project connected with decide: cloud.`,
    );
  let prepared;
  try {
    prepared = prepare(command, job, keysOf(document));
  } catch (error) {
    return warn(`${(error as Error).message}`);
  }
  const to = {
    url: (connect.url ?? DEFAULT_CONTROL_PLANE_URL).replace(/\/+$/, ""),
    environment: connect.environment!,
  };
  setOutputs(
    io,
    {
      run: prepared.run,
      trigger: prepared.trigger,
      ...to,
    },
    warn,
  );
  const now = Date.now();
  const deadline = now + startDeadlineMs(job);
  try {
    await postEvent(
      io,
      { ...to, workspace: workspaceOf(io) },
      {
        run: { key: prepared.run },
        lifecycle: {
          event: "started",
          job: name,
          trigger: prepared.trigger,
          at: new Date(now).toISOString(),
          deadline: new Date(deadline).toISOString(),
        },
      },
      warn,
    );
  } catch (error) {
    warn(`${(error as Error).message}.`);
  }
}

/** GitHub's result for a workflow's job (`needs.<job>.result`). */
const GITHUB_RESULTS = ["success", "failure", "cancelled", "skipped"];
const OUTCOMES: readonly JobOutcome[] = [
  "succeeded",
  "failed",
  "timed_out",
  "stopped",
  "refused",
  "not_started",
];

/**
 * `nodrail job report finished <name>`, in the workflow's job after the
 * one that ran the agent: sends its end, as GitHub's result for that job
 * (`NODRAIL_JOB_RESULT`), with the outcome and exit code that job reported
 * (`NODRAIL_JOB_OUTCOME`, `NODRAIL_JOB_EXIT_CODE`), which the control plane
 * keeps only when they agree with GitHub's result. The run, trigger, URL
 * and environment are the start's (`NODRAIL_RUN`, `NODRAIL_JOB_TRIGGER`,
 * `NODRAIL_URL`, `NODRAIL_ENVIRONMENT`). It reads no project.
 */
async function reportFinished(command: Command, name: string) {
  const { io } = command;
  inWorkflowOnly(io, name);
  const { env } = io;
  const warn = warner(io, name);
  const run = env.NODRAIL_RUN ?? "";
  if (!run.startsWith(`job:${name}:`))
    return command.say(
      `Job ${name}'s end isn't reported: its start named no run.`,
    );
  const result = env.NODRAIL_JOB_RESULT ?? "";
  const trigger = env.NODRAIL_JOB_TRIGGER ?? "";
  if (!GITHUB_RESULTS.includes(result) || !trigger)
    return warn("its GitHub result or trigger is missing.");
  const outcome = OUTCOMES.find((each) => each === env.NODRAIL_JOB_OUTCOME);
  const exit = exitCodeHint(env.NODRAIL_JOB_EXIT_CODE);
  try {
    const url = new URL(env.NODRAIL_URL ?? "").origin;
    await postEvent(
      io,
      {
        url,
        environment: env.NODRAIL_ENVIRONMENT ?? "",
        workspace: workspaceOf(io),
      },
      {
        run: { key: run },
        lifecycle: {
          event: "finished",
          job: name,
          trigger,
          at: new Date().toISOString(),
          result,
          ...(outcome ? { outcome } : {}),
          ...(exit === undefined ? {} : { exit_code: exit }),
        },
      },
      warn,
    );
  } catch (error) {
    warn(`${(error as Error).message}.`);
  }
}

export const REPORT_USAGE =
  "Usage: nodrail job report started|finished <name> (in the job's workflow)";

/** `nodrail job report started|finished <name>`; it exits 0 whatever is sent. */
export async function jobReport(command: Command) {
  const [, which, name, ...rest] = command.args;
  if (
    (which !== "started" && which !== "finished") ||
    !name ||
    !JOB_NAME.test(name) ||
    rest.length
  )
    throw new UsageError(REPORT_USAGE);
  await (which === "started"
    ? reportStarted(command, name)
    : reportFinished(command, name));
}

/** In a job's workflow, the outcome and exit code the reporting job after it reads. */
export function workflowOutputs(
  io: Io,
  job: SetupJob,
  result: { outcome: JobOutcome; exit_code: number | null },
) {
  if (!inWorkflow(io, job)) return;
  setOutputs(
    io,
    {
      outcome: result.outcome,
      exit_code: result.exit_code === null ? "" : String(result.exit_code),
    },
    warner(io, job.name),
  );
}
