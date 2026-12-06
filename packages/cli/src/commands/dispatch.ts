// The grouped dispatch leases of this Git clone: list them, and release one
// parent session's after a person confirms that the host session and its
// synchronous calls have ended.
import {
  git,
  listDispatches,
  nodrailDirectory,
  releaseDispatchSession,
} from "@nodrail/sdk/ledger";
import type { Command } from "../context.ts";
import { CliError, UsageError } from "../io.ts";

const USAGE =
  "Usage: nodrail dispatch list | nodrail dispatch release <session-ref|session-id> --confirm-ended";

function validateDispatch(command: Pick<Command, "args" | "values">) {
  const [action, session] = command.args;
  if (action === "list" && command.args.length === 1) return;
  if (
    action !== "release" ||
    command.args.length !== 2 ||
    !session?.trim() ||
    !command.values["confirm-ended"]
  )
    throw new UsageError(USAGE);
}

/** The clone's lease folder: leases are kept per Git clone, never elsewhere. */
function leaseDirectory(command: Command) {
  if (!git(command.io.cwd, ["rev-parse", "--git-common-dir"]))
    throw new CliError(
      "Grouped dispatch leases are scoped to a Git clone; run this command in that clone.",
    );
  return nodrailDirectory(command.io.cwd, command.io.env);
}

function list(command: Command) {
  const dispatches = listDispatches(leaseDirectory(command), new Date());
  command.print({ dispatches }, () =>
    dispatches.length
      ? [
          "SESSION       LIMIT                 STARTED                   LAST SEEN                 EXPIRES",
          ...dispatches.map((each) =>
            [
              (each.session ?? "(unknown)").padEnd(13),
              (each.limit ?? "(unknown)").padEnd(21),
              each.started_at.padEnd(25),
              each.last_seen_at.padEnd(25),
              each.expired ? "expired" : each.expires_at,
            ].join(" "),
          ),
          "",
          "Once a session has ended, `nodrail dispatch release <session> --confirm-ended` frees its dispatches.",
        ].join("\n")
      : "No grouped dispatch leases are held in this clone.",
  );
}

async function dispatch(command: Command) {
  validateDispatch(command);
  if (command.args[0] === "list") return list(command);
  const session = command.args[1]!.trim();
  const released = releaseDispatchSession(leaseDirectory(command), session);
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
