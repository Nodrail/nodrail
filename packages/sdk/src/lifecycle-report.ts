// A job attempt's start and end as a connected project's control plane
// takes them (`run.lifecycle`): what `nodrail job run` recorded in the
// run's ledger, never the brief, the event, the environment or a secret.
// Sent the way the hook sends its steps: queued beside them for
// `POST /runtime/runs/lifecycle`, with the run's keys declared
// `share: cloud`, in the form the server reads (`forServer`), so a control
// plane that doesn't read `run.lifecycle` is never sent one.
import type { QueuedLifecycle } from "./decision-report.ts";
import { decisionDestination, decisionFolder } from "./decision-destination.ts";
import { sendDecisionQueue } from "./decision-sender.ts";
import { readHookConnection } from "./hook-connection.ts";
import { hookCredential } from "./hook-credential.ts";
import type { JobTriggerKind } from "./job-brief.ts";
import { withKeys, type KeyValues } from "./keys.ts";
import type { JOB_RUNNERS } from "./project-manifest.ts";
import { runRef } from "./reporting-spans.ts";
import type { RunEvent } from "./runs.ts";
import { enqueue, wakeSender } from "./telemetry.ts";

export type JobRunner = (typeof JOB_RUNNERS)[number];

type Started = Extract<RunEvent, { type: "run.started" }>;
type Finished = Extract<RunEvent, { type: "run.finished" }>;

/** Steps of one input a start reports, at most: the ledger keeps more. */
export const MAX_REPORTED_INPUT_STEPS = 20;

/** A run as the control plane knows it: by its ref, which reports already are. */
/**
 * The longest step id a start reports; a longer one is left out, which
 * keeps the most a start can carry under what the control plane keeps.
 */
export const MAX_REPORTED_STEP_ID = 100;

/**
 * What a start's inputs read, as the control plane takes it (`run.inputs`):
 * each input's query, digest, where it read and how many steps, and up to
 * MAX_REPORTED_INPUT_STEPS of the steps shown, each by its run's ref (a
 * hash of the run's name, as reports name runs, always: a Cloud answer's
 * run is a connected run's name, whose hash the control plane keeps as
 * its `key_ref`) and its step id, up to MAX_REPORTED_STEP_ID characters. Never a
 * value, and never a run's name, which can hold a key kept on the machine.
 */
const reportedInputs = (inputs: NonNullable<Started["inputs"]>) =>
  inputs.map((input) => ({
    name: input.name,
    query: input.query,
    digest: input.digest,
    source: input.source,
    count: input.count,
    steps: input.steps
      .filter((step) => step.step.length <= MAX_REPORTED_STEP_ID)
      .slice(0, MAX_REPORTED_INPUT_STEPS)
      .map((step) => ({ run: runRef(step.run), step: step.step })),
  }));

/** What every lifecycle item says of its attempt, besides the ledger event. */
export type AttemptOf = {
  runner: JobRunner;
  trigger: JobTriggerKind;
  /** The run's keys that may leave the machine (`share: cloud`). */
  keys?: Readonly<KeyValues> | null;
};

/**
 * One attempt starting or ending, as the control plane takes it: the job,
 * what started it, which invocation and attempt, where it runs, and its
 * start's deadline and what its inputs read, or its end's outcome and
 * exit code. The token digest a
 * start records stays in the ledger: it proves a session only here. Null
 * for an event without an invocation, which only a preview build wrote.
 */
export function lifecycleItem(
  run: string,
  event: Started | Finished,
  attempt: AttemptOf,
): Record<string, unknown> | null {
  if (event.invocation === undefined) return null;
  const common = {
    job: event.job,
    trigger: attempt.trigger,
    runner: attempt.runner,
    invocation: event.invocation,
    attempt: event.attempt,
    at: event.at,
  };
  return {
    run: withKeys({ key: run }, attempt.keys),
    lifecycle:
      event.type === "run.started"
        ? {
            ...common,
            event: "started",
            ...(event.deadline ? { deadline: event.deadline } : {}),
            ...(event.inputs?.length
              ? { inputs: reportedInputs(event.inputs) }
              : {}),
          }
        : {
            ...common,
            event: "finished",
            outcome: event.outcome,
            exit_code: event.exit_code,
          },
  };
}

/** Sends a connected project's job lifecycle; see `lifecycleReporter`. */
export type LifecycleReporter = {
  report: (item: Record<string, unknown>) => void;
  /** Waits for what is being sent now: the command's last word. */
  settled: () => Promise<void>;
};

/**
 * The reporter for the project whose applied connection is `file`
 * (`.nodrail/connect.json`), or null when it decides locally. It queues
 * each item in the hook's own decision queue for this connection and sends
 * the queue here, in this process, instead of waking a detached sender:
 * `nodrail job run` lives as long as its job. When a sender already holds
 * the queue (the hook's), that one sends the item. A failure to reach the
 * control plane keeps the queue for the next sender, as for the hook.
 * Throws when the connection or its credential can't be read; once made,
 * it never throws: what can't be queued or sent is told to `warn`.
 */
export async function lifecycleReporter(input: {
  file: string;
  home: string;
  env: Record<string, string | undefined>;
  fetch?: typeof fetch;
  warn?: (why: string) => void;
}): Promise<LifecycleReporter | null> {
  const { file, home, env } = input;
  const settings = readHookConnection(file, true);
  if (settings.decide !== "cloud") return null;
  const token = await hookCredential(settings, env, home);
  const { binding } = decisionDestination(file, env, {
    config: settings,
    token,
  });
  const folder = decisionFolder(home, file, binding);
  const sending: Promise<void>[] = [];
  const said = (error: unknown) =>
    input.warn?.((error as Error).message ?? String(error));
  const send = () => {
    try {
      wakeSender(folder, () => {
        // Held by this process until the queue is sent: it releases it.
        sending.push(
          sendDecisionQueue(folder, file, env, {
            fetch: input.fetch,
            home,
          }).catch(said),
        );
      });
    } catch (error) {
      said(error);
    }
  };
  return {
    report: (item) => {
      const entry: QueuedLifecycle = { type: "lifecycle", item };
      try {
        if (enqueue(folder, entry)) send();
      } catch (error) {
        said(error);
      }
    },
    settled: async () => {
      // Each send drains the queue; one taken over from another sender
      // finished before this item came is sent now.
      send();
      await Promise.all(sending);
    },
  };
}
