// Stopping a run: a kill switch for one piece of work. While the latest of
// the run's `run.stopped` and `run.resumed` is a stop, every call in it is
// denied, whatever the rules say, until a person resumes it. Locally the
// ledger holds the stop (`nodrail stop`, or a loop guard with
// `then: stop_run`); on a control-plane connection the control plane does.
import { existsSync } from "node:fs";
import { nonEmptyText } from "./actions.ts";
import {
  ledgerDirectory,
  readRun,
  record,
  runFile,
  runKey,
  withRunLock,
  type Environment,
} from "./ledger.ts";
import type { RunEvent } from "./runs.ts";

export type RunStopped = Extract<RunEvent, { type: "run.stopped" }>;
export type RunResumed = Extract<RunEvent, { type: "run.resumed" }>;

/** A stop's reason, as runs keep it: one line, at most 500 characters. */
export const MAX_STOP_REASON = 500;

/** The stop in force, or null: the latest of the run's stops and resumes. */
export function latestStop(events: readonly RunEvent[]): RunStopped | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === "run.stopped") return event;
    if (event?.type === "run.resumed") return null;
  }
  return null;
}

/** What a stopped run's calls are told, so the agent stops and says why. */
export function stopRefusal(
  run: string,
  stop: { by: "person" | "guard"; reason: string },
) {
  const reason = stop.reason.trim().replace(/[.\s]+$/, "");
  return `Nodrail: run ${run} was stopped (${stop.by}): ${reason}. A person can resume it in the console or with nodrail resume.`;
}

/** A reason as one line that fits a stop: spaces collapsed, cut at 500. */
export function stopReason(text: string) {
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_STOP_REASON);
}

/**
 * The stop in force for the call's run, read without the run lock, for rules
 * that keep no ledger: a hook that never touches the ledger still honours
 * `nodrail stop`. Nothing is written, not even a session pin; a folder with
 * no ledger at all costs one look.
 */
export function ledgerStop(
  event: { cwd?: unknown; session_id?: unknown },
  env: Environment,
) {
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  const directory = ledgerDirectory(cwd, env);
  if (!existsSync(directory)) return null;
  const run = runKey(cwd, nonEmptyText(event.session_id), env, { pin: false });
  if (!run || !existsSync(runFile(directory, run))) return null;
  const stop = latestStop(readRun(directory, run));
  return stop ? { run, stop } : null;
}

/** Whether the ledger changed, and the stop in force afterwards (null: running). */
export type StopChange = { changed: boolean; stop: RunStopped | null };

/**
 * Stops a run in its ledger, under its lock. A run already stopped stays
 * stopped as it was: the first reason stands.
 */
export function stopInLedger(
  directory: string,
  run: string,
  stop: { reason: string; at: Date },
): StopChange {
  const reason = stopReason(stop.reason);
  if (!reason) throw new Error("A stop needs a reason.");
  return withRunLock(directory, run, () => {
    const now = latestStop(readRun(directory, run));
    if (now) return { changed: false, stop: now };
    const event: RunStopped = {
      type: "run.stopped",
      at: stop.at.toISOString(),
      by: "person",
      reason,
    };
    record(directory, run, event);
    return { changed: true, stop: event };
  });
}

/** Resumes a stopped run in its ledger, under its lock; a running one is left as it is. */
export function resumeInLedger(
  directory: string,
  run: string,
  at: Date,
): StopChange {
  return withRunLock(directory, run, () => {
    if (!latestStop(readRun(directory, run)))
      return { changed: false, stop: null };
    const event: RunResumed = {
      type: "run.resumed",
      at: at.toISOString(),
      by: "person",
    };
    record(directory, run, event);
    return { changed: true, stop: null };
  });
}

export type GuardStop = { run: string; guard: string; reason: string };

/** How long telling the control plane of a guard's stop may take. */
const TELL_TIMEOUT_MS = 3_000;

/**
 * Tells the control plane that a loop guard stopped a connected run, so
 * every call in it is refused there until a person resumes it. The call
 * that tripped the guard is already denied; a failure only warns, and the
 * guard keeps denying the repeat.
 */
export async function tellStop(
  config: { url: string; token: string; fetch?: typeof fetch },
  stop: GuardStop,
): Promise<string | null> {
  try {
    const response = await (config.fetch ?? fetch)(
      `${config.url}/api/v1/runtime/runs/stop`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(stop),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(TELL_TIMEOUT_MS),
      },
    );
    if (response.ok) return null;
    return `Nodrail: guard ${stop.guard} stopped run ${stop.run} here, but the control plane answered ${response.status}; it still denies the repeated call.\n`;
  } catch (error) {
    return `Nodrail: guard ${stop.guard} stopped run ${stop.run} here, but the control plane couldn't be told (${(error as Error).message}); it still denies the repeated call.\n`;
  }
}

/**
 * Connected, the control plane holds a run's stop: the hook doesn't read the
 * ledger's, and a guard's stop is collected while the call is decided, then
 * told to the control plane once the decision is made. Local, nothing.
 */
export function connectedStops(
  remote:
    { url: string; token: string; fetch?: typeof fetch } | null | undefined,
  settings: { decide: string } | null,
) {
  const config = settings?.decide === "cloud" ? remote : null;
  const stops: GuardStop[] = [];
  return {
    options: config
      ? {
          controlPlaneStops: true,
          guardStopped: (stop: GuardStop) => {
            stops.push(stop);
          },
        }
      : {},
    async tell(warn: (text: string) => void) {
      for (const stop of config ? stops : []) {
        const warning = await tellStop(config!, stop);
        if (warning) warn(warning);
      }
    },
  };
}
