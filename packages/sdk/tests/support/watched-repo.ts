// A repository in audit mode (`connect: { decide: local, enforce: watch }`),
// or enforcing the same policy, with its hook run in-process.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { ledgerDirectory } from "../../src/ledger.ts";
import { cli } from "../run-cli.ts";
import { ledgerEvents, scratchRepo } from "./hook-answers.ts";

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** A repository whose lock pins `connect: { decide: local, enforce }`. */
export function watchedRepo(
  rules: string,
  enforce: "on" | "watch" = "watch",
  applied = enforce,
) {
  const { repo, file } = scratchRepo(rules, "nodrail-watch-", "main");
  const manifest = stringify({ connect: { decide: "local", enforce } });
  writeFileSync(join(repo, "nodrail.yaml"), manifest);
  writeFileSync(
    join(repo, "nodrail.lock.yaml"),
    stringify({
      manifest: { sha256: digest(manifest) },
      effective: { sha256: digest(rules) },
      workspace: { sha256: "4".repeat(64) },
    }),
  );
  mkdirSync(join(repo, ".nodrail"));
  const config = join(repo, ".nodrail", "connect.json");
  writeFileSync(config, JSON.stringify({ decide: "local", enforce: applied }));
  let calls = 0;
  const send = (event: Record<string, unknown>) =>
    cli(
      ["hook", file, "--connect", config],
      JSON.stringify({
        session_id: "s-1",
        cwd: repo,
        transcript_path: "/dev/null",
        ...event,
      }),
    );
  return {
    repo,
    /** Any hook event of the session, or of the one it names. */
    send,
    call: (
      tool_name: string,
      tool_input: object,
      fields: Record<string, unknown> = {},
    ) =>
      send({
        hook_event_name: "PreToolUse",
        tool_use_id: `toolu_${++calls}`,
        tool_name,
        tool_input,
        ...fields,
      }),
    ledger: ledgerDirectory(repo, {}),
    events: () => ledgerEvents(join(repo, ".git", "nodrail", "runs")),
    watched: () =>
      ledgerEvents(join(repo, ".git", "nodrail", "runs")).filter(
        (event) => event.type === "run.watched",
      ),
    /** The leases its run limits hold, as the clone's store keeps them. */
    leases: () => {
      const store = join(repo, ".git", "nodrail", "leases.json");
      return existsSync(store) ? readFileSync(store, "utf8") : "";
    },
  };
}
