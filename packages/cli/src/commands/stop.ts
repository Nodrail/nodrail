import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import {
  enqueue,
  runEventSpan,
  spoolFolder,
  startSender,
  telemetryId,
  wakeSender,
} from "@nodrail/sdk/command-line";
import {
  ledgerDirectory,
  pendingGuardStop,
  readWholeRun,
  runFile,
  runKey,
  stopInLedger,
  stopReason,
  type RunResumed,
  type RunStopped,
  leaseStores,
  releaseAcross,
} from "@nodrail/sdk/ledger";
import type { Command } from "../context.ts";
import { CliError, UsageError } from "../io.ts";
import { TELEMETRY_FILE } from "../setup/connections.ts";

const STOP_USAGE = "Usage: nodrail stop [<run>] --reason <text>";

/** The project folder holding the cwd: the nearest one up with a nodrail.yaml. */
function projectAt(folder: string) {
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(join(at, "nodrail.yaml"))) return at;
    if (dirname(at) === at) return null;
  }
}

/** The control plane a project is connected to, as its nodrail.yaml says. */
function connectedAt(root: string | null) {
  if (!root) return null;
  try {
    const connect = (
      parse(readFileSync(join(root, "nodrail.yaml"), "utf8")) as {
        connect?: { decide?: string; url?: string };
      } | null
    )?.connect;
    return connect?.decide === "cloud" ? (connect.url ?? "Nodrail") : null;
  } catch {
    return null;
  }
}

/**
 * Tells local reporting a person stopped or resumed the run, as the hook
 * reports a guard's stop: who, never why. Only where the project reports,
 * and never in the way of the stop: a failure to queue it is ignored.
 */
export function reportStop(
  command: Command,
  run: string,
  event: RunStopped | RunResumed,
) {
  const root = projectAt(command.io.cwd);
  const file = root ? join(root, TELEMETRY_FILE) : null;
  if (!file || !existsSync(file)) return;
  const { io } = command;
  try {
    const folder = spoolFolder(io.home, file);
    enqueue(
      folder,
      runEventSpan({
        run,
        event,
        host: "nodrail",
        machine: telemetryId(io.home),
      }),
    );
    const self = [...(io.self ?? [process.argv[1] ?? ""]), "policy"];
    wakeSender(folder, () => startSender(self, folder, file));
  } catch {
    // Reporting never changes a stop.
  }
}

/** The run a command names, or the folder's branch run; refuses a bad usage. */
function namedRun(command: Command, verb: "stop" | "resume") {
  const { io, values, args } = command;
  if (args.length > 1 || (args[0] && values.run))
    throw new UsageError(
      verb === "stop" ? STOP_USAGE : "Usage: nodrail resume [<run>]",
    );
  const named = (args[0] ?? values.run)?.trim();
  return {
    named,
    run: named || runKey(io.cwd, null, io.env, { pin: false }),
  };
}

/** Whether the ledger alone holds the run's stop: a guard's, never handed over. */
function pendingHere(directory: string, run: string | null) {
  return (
    !!run &&
    existsSync(runFile(directory, run)) &&
    !!pendingGuardStop(readWholeRun(directory, run))
  );
}

/**
 * The local run a stop or resume is about: the one named, else the current
 * folder's branch, as the hook names it with no session. A connected folder's
 * runs are the control plane's, so nothing is written here, except to resume
 * a loop guard's stop the control plane never took: the ledger alone holds
 * that one, so only `nodrail resume` can lift it.
 */
export function localRun(command: Command, verb: "stop" | "resume") {
  const { io } = command;
  const connected = connectedAt(projectAt(io.cwd));
  const refusal = new CliError(
    `This folder is connected to ${connected}, which holds its runs' stops. ${verb === "stop" ? "Stop" : "Resume"} the run in the console (Activity → Runs), or with PATCH /api/v1/runs/{id}/${verb}.`,
  );
  if (connected && verb === "stop") throw refusal;
  const { named, run } = namedRun(command, verb);
  const directory = ledgerDirectory(io.cwd, io.env);
  if (connected && !pendingHere(directory, run)) throw refusal;
  if (!run)
    throw new UsageError(
      `There is no run here to ${verb}: name it, as \`nodrail-policy runs\` lists it, or use --run.`,
    );
  // A run named by hand must be one the ledger has: a typo would otherwise
  // report success while the real run goes on. The folder's own run may be
  // stopped before its first call.
  if (named && !existsSync(runFile(directory, run)))
    throw new CliError(
      `There is no run ${run} in this folder's ledger, so nothing was ${verb === "stop" ? "stopped" : "resumed"}. \`nodrail-policy runs\` lists its runs; leave the name out for this branch's run.`,
    );
  return { directory, run };
}

/**
 * A stopped run's run limit leases, given back in this clone's store and
 * this machine's: a stop is read only from this clone's ledger, so another
 * clone counting across the machine would otherwise wait for them to run
 * out. Best effort: what isn't given back runs out on its own.
 */
function letGo(command: Command, run: string) {
  const { cwd, env } = command.io;
  try {
    releaseAcross(leaseStores(cwd, env, "existing"), { run });
  } catch (error) {
    command.io.err(
      `Its run limit leases couldn't be given back (${(error as Error).message}); they run out on their own.`,
    );
  }
}

/**
 * `nodrail stop [run] --reason <text>`: stops a local run in its ledger.
 * Every call in it is denied, whatever the rules say, until a person runs
 * `nodrail resume`. A run already stopped keeps its first reason.
 */
export async function stop(command: Command) {
  const reason = stopReason(command.values.reason ?? "");
  if (!reason) throw new UsageError(STOP_USAGE);
  const { directory, run } = localRun(command, "stop");
  const { changed, stop: stopped } = stopInLedger(directory, run, {
    reason,
    at: new Date(),
  });
  if (changed) reportStop(command, run, stopped!);
  if (changed) letGo(command, run);
  const { at, by, guard } = stopped!;
  command.print(
    {
      run,
      changed,
      stopped: { at, by, ...(guard ? { guard } : {}), reason: stopped!.reason },
    },
    () =>
      changed
        ? `Stopped run ${run}: ${reason}\nEvery call in it is denied until a person runs \`nodrail resume ${run}\`.`
        : `Run ${run} was already stopped (${by}): ${stopped!.reason}`,
  );
}
