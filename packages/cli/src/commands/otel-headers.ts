import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  hookCredential,
  readHookConnection,
  secretValue,
} from "@nodrail/sdk/command-line";
import { telemetryFile } from "@nodrail/sdk/yaml";
import type { Command } from "../context.ts";
import { CliError, UsageError } from "../io.ts";
import { TRACES_PATH } from "../setup/agent-usage.ts";
import { MANIFEST_FILE } from "../project/lockfile.ts";
import { CONNECT_FILE } from "../setup/connect.ts";
import { TELEMETRY_FILE } from "../setup/connections.ts";

const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === "ENOENT";

/** The connected project's machine credential, or null when not connected. */
async function connectedCredential(command: Command, root: string) {
  if (!existsSync(join(root, CONNECT_FILE))) return null;
  let settings;
  try {
    settings = readHookConnection(join(root, CONNECT_FILE));
  } catch (error) {
    throw new CliError(
      `nodrail otel-headers: ${CONNECT_FILE} doesn't match the locked project (${(error as Error).message}); run nodrail apply.`,
    );
  }
  if (settings.decide !== "cloud") return null;
  try {
    return await hookCredential(settings, command.io.env, command.io.home);
  } catch (error) {
    throw new CliError(`nodrail otel-headers: ${(error as Error).message}.`);
  }
}

/** Local reporting's personal token, when it reports to a Nodrail. */
function reportingToken(command: Command, root: string) {
  let text: string;
  try {
    text = readFileSync(join(root, TELEMETRY_FILE), "utf8");
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  const parsed = telemetryFile.safeParse(JSON.parse(text));
  if (!parsed.success) return null;
  const { endpoint, bearer } = parsed.data.traces;
  if (!bearer || new URL(endpoint).pathname !== TRACES_PATH) return null;
  let token: string;
  try {
    token = secretValue(bearer, command.io.env);
  } catch (error) {
    throw new CliError(`nodrail otel-headers: ${(error as Error).message}.`);
  }
  if (!token.startsWith("ndp_"))
    throw new CliError(
      "nodrail otel-headers: the reporting token isn't a Nodrail personal token (ndp_).",
    );
  return token;
}

/** What marks a project folder: its manifest, or what apply wrote for it. */
const PROJECT_MARKS = [MANIFEST_FILE, CONNECT_FILE, TELEMETRY_FILE];

/**
 * The project the folder is in: the nearest folder, from it upward, that
 * holds nodrail.yaml or what apply wrote for the project. Claude Code may
 * run the helper from another folder of the project than its root, and
 * without CLAUDE_PROJECT_DIR set, so the helper's `.` must still find the
 * project. The folder itself when none does. (`~/.nodrail` alone, the
 * CLI's own settings, doesn't make the home folder a project.)
 */
function projectRoot(folder: string) {
  for (let at = folder; ; at = dirname(at)) {
    if (PROJECT_MARKS.some((mark) => existsSync(join(at, mark)))) return at;
    if (dirname(at) === at) return folder;
  }
}

/**
 * `nodrail otel-headers <project folder>`: Claude Code's otelHeadersHelper.
 * Prints the Authorization header its OpenTelemetry exporter sends with the
 * agent's usage, as JSON, and nothing else: the machine credential of a
 * connected project, or the personal token of local reporting, of the
 * project the folder is in. It reads only; the credential never goes in a
 * file.
 */
export async function otelHeaders(command: Command) {
  if (command.args.length !== 1)
    throw new UsageError("Usage: nodrail otel-headers <project folder>");
  const root = projectRoot(resolve(command.io.cwd, command.args[0]!));
  const credential =
    (await connectedCredential(command, root)) ?? reportingToken(command, root);
  if (!credential)
    throw new CliError(
      "nodrail otel-headers: this project isn't connected and doesn't report to Nodrail; run nodrail apply.",
    );
  command.io.write(
    `${JSON.stringify({ Authorization: `Bearer ${credential}` })}\n`,
  );
}
