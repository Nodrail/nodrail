import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import {
  ledgerDirectory,
  runKey,
  stopInLedger,
  stopReason,
} from "@nodrail/sdk/ledger";
import type { Command } from "../context.ts";
import { CliError, UsageError } from "../io.ts";

const STOP_USAGE = "Usage: nodrail stop [<run>] --reason <text>";

/** The control plane a folder is connected to, from the nearest nodrail.yaml up. */
function connectedAt(folder: string) {
  for (let at = folder; ; at = dirname(at)) {
    const file = join(at, "nodrail.yaml");
    if (existsSync(file)) {
      try {
        const connect = (
          parse(readFileSync(file, "utf8")) as {
            connect?: { decide?: string; url?: string };
          } | null
        )?.connect;
        return connect?.decide === "cloud" ? (connect.url ?? "Nodrail") : null;
      } catch {
        return null;
      }
    }
    if (dirname(at) === at) return null;
  }
}

/**
 * The local run a stop or resume is about: the one named, else the current
 * folder's branch, as the hook names it with no session. A connected folder's
 * runs are the control plane's, so nothing is written here.
 */
export function localRun(command: Command, verb: "stop" | "resume") {
  const { io, values, args } = command;
  const connected = connectedAt(io.cwd);
  if (connected)
    throw new CliError(
      `This folder is connected to ${connected}, which holds its runs' stops. ${verb === "stop" ? "Stop" : "Resume"} the run in the console (Activity → Runs), or with PATCH /api/v1/runs/{id}/${verb}.`,
    );
  if (args.length > 1 || (args[0] && values.run))
    throw new UsageError(
      verb === "stop" ? STOP_USAGE : "Usage: nodrail resume [<run>]",
    );
  const named = args[0] ?? values.run;
  const run = named?.trim() || runKey(io.cwd, null, io.env, { pin: false });
  if (!run)
    throw new UsageError(
      `There is no run here to ${verb}: name it, as \`nodrail-policy runs\` lists it, or use --run.`,
    );
  return { directory: ledgerDirectory(io.cwd, io.env), run };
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
