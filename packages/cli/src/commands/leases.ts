// The run limit leases of this Git clone: list them, and release one
// session's after a person confirms that the host session and its calls
// have ended.
import {
  git,
  listLeases,
  nodrailDirectory,
  releaseLeases,
} from "@nodrail/sdk/ledger";
import type { Command } from "../context.ts";
import { CliError, UsageError } from "../io.ts";

const USAGE =
  "Usage: nodrail leases list | nodrail leases release <session-ref|session-id> --confirm-ended";

function validateLeases(command: Pick<Command, "args" | "values">) {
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
      "Run limit leases are scoped to a Git clone; run this command in that clone.",
    );
  return nodrailDirectory(command.io.cwd, command.io.env);
}

function list(command: Command) {
  const leases = listLeases(leaseDirectory(command), new Date());
  command.print({ leases }, () =>
    leases.length
      ? [
          "SESSION       HOLDS     LIMIT                 STARTED                   LAST SEEN                 EXPIRES",
          ...leases.map((each) =>
            [
              each.session.padEnd(13),
              each.holds.padEnd(9),
              each.limit.padEnd(21),
              each.started_at.padEnd(25),
              each.last_seen_at.padEnd(25),
              each.expired ? "expired" : each.expires_at,
            ].join(" "),
          ),
          "",
          "Once a session has ended, `nodrail leases release <session> --confirm-ended` frees its leases.",
        ].join("\n")
      : "No run limit leases are held in this clone.",
  );
}

async function leases(command: Command) {
  validateLeases(command);
  if (command.args[0] === "list") return list(command);
  const session = command.args[1]!.trim();
  const released = releaseLeases(leaseDirectory(command), { session });
  command.print({ released }, () =>
    released
      ? `Released ${released} lease(s) of the confirmed-ended session.`
      : "No leases were held by that session.",
  );
}

export const leasesEntry = {
  run: leases,
  options: ["confirm-ended"],
  validate: validateLeases,
};
