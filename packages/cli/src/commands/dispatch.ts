// Reconcile only the grouped dispatch leases of one parent session, after a
// person confirms that the host session and its synchronous calls have ended.
import {
  git,
  nodrailDirectory,
  releaseDispatchSession,
} from "@nodrail/sdk/ledger";
import type { Command } from "../context.ts";
import { CliError, UsageError } from "../io.ts";

const USAGE = "Usage: nodrail dispatch release <session-id> --confirm-ended";

function validateDispatch(command: Pick<Command, "args" | "values">) {
  if (
    command.args.length !== 2 ||
    command.args[0] !== "release" ||
    !command.args[1]?.trim() ||
    !command.values["confirm-ended"]
  )
    throw new UsageError(USAGE);
}

async function dispatch(command: Command) {
  validateDispatch(command);
  const session = command.args[1]!;
  if (!git(command.io.cwd, ["rev-parse", "--git-common-dir"]))
    throw new CliError(
      "Grouped dispatch leases are scoped to a Git clone; run this command in that clone.",
    );
  const released = releaseDispatchSession(
    nodrailDirectory(command.io.cwd, command.io.env),
    session,
  );
  command.print({ released }, () =>
    released
      ? `Released ${released} unresolved dispatch lease(s) for the confirmed-ended session.`
      : "No dispatch leases were held by that session.",
  );
}

export const dispatchEntry = {
  run: dispatch,
  options: ["confirm-ended"],
  validate: validateDispatch,
};
