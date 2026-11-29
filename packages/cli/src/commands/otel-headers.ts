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
import { TRACES_PATH, usageEndpoint } from "../setup/agent-usage.ts";
import { claudeManaged, MANAGED_FOLDERS } from "../setup/managed.ts";
import { relyingOnProject, userSettingsEnv } from "../setup/user-usage.ts";
import { MANIFEST_FILE } from "../project/lockfile.ts";
import { CONNECT_FILE } from "../setup/connect.ts";
import { TELEMETRY_FILE } from "../setup/connections.ts";

const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === "ENOENT";

type Sent = { origin: string; credential: string };

/** The connected project's machine credential, or null when not connected. */
async function connectedCredential(
  command: Command,
  root: string,
): Promise<Sent | null> {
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
    return {
      origin: new URL(settings.url).origin,
      credential: await hookCredential(
        settings,
        command.io.env,
        command.io.home,
      ),
    };
  } catch (error) {
    throw new CliError(`nodrail otel-headers: ${(error as Error).message}.`);
  }
}

/** Local reporting's personal token, when it reports to a Nodrail. */
function reportingToken(command: Command, root: string): Sent | null {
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
  return { origin: new URL(endpoint).origin, credential: token };
}

/** What marks a project folder: its manifest, or what apply wrote for it. */
const PROJECT_MARKS = [MANIFEST_FILE, CONNECT_FILE, TELEMETRY_FILE];

/**
 * The project the folder is in: the nearest folder, from it upward, that
 * holds nodrail.yaml or what apply wrote for the project. Claude Code runs
 * the helper in the folder its session runs in, which may be below the
 * project's root, and without CLAUDE_PROJECT_DIR set. The folder itself, or
 * null for `outside`, when none does. (`~/.nodrail` alone, the CLI's own
 * settings, doesn't make the home folder a project.)
 */
function projectRoot(folder: string): string | null {
  for (let at = folder; ; at = dirname(at)) {
    if (PROJECT_MARKS.some((mark) => existsSync(join(at, mark)))) return at;
    if (dirname(at) === at) return null;
  }
}

/** The project's credential, and the Nodrail it is for; or why there is none. */
async function sent(command: Command, root: string) {
  const found =
    (await connectedCredential(command, root)) ?? reportingToken(command, root);
  if (!found)
    throw new CliError(
      "nodrail otel-headers: this project isn't connected and doesn't report to Nodrail; run nodrail apply.",
    );
  return found;
}

const header = (command: Command, credential: string) =>
  command.io.write(
    `${JSON.stringify({ Authorization: `Bearer ${credential}` })}\n`,
  );

/** The exporter's endpoints in the helper's environment, as Claude Code set them. */
const ENDPOINTS = [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
  "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
] as const;

/**
 * Whether the exporter sends to `origin` and nowhere else, as far as can
 * be told here: the endpoints in the helper's environment (Claude Code
 * passes its own), else those in the user settings, and none of an
 * administrator's managed settings pointing elsewhere.
 */
function exportsTo(
  command: Command,
  origin: string,
  file: string | null,
  managed: string | undefined,
) {
  const expected = usageEndpoint(origin);
  const fits = (value: unknown) =>
    typeof value === "string" &&
    (value === expected || value.startsWith(`${expected}/`));
  const { env } = command.io;
  const settings = file === null ? {} : userSettingsEnv(file);
  const admin =
    (claudeManaged(managed)?.env as Record<string, unknown> | undefined) ?? {};
  return ENDPOINTS.every((name) => {
    for (const source of [admin, env, settings])
      if (source[name] !== undefined) return fits(source[name]);
    return name !== "OTEL_EXPORTER_OTLP_ENDPOINT";
  });
}

/**
 * `nodrail otel-headers [<project folder>]`: Claude Code's
 * otelHeadersHelper. Prints the Authorization header its OpenTelemetry
 * exporter sends with the agent's usage, as JSON, and nothing else: the
 * machine credential of a connected project, or the personal token of
 * local reporting. It reads only; the credential never goes in a file.
 *
 * Without a folder, as the user settings run it, the project is the one
 * Claude Code runs in, and only one whose usage apply set up to go there
 * (in this folder, or in another worktree or checkout of the same project,
 * by its id), or that an administrator's managed settings send to its
 * Nodrail.
 * Outside such a project, or when the exporter would send elsewhere, it
 * prints nothing: Claude Code then exports nothing from that session, and
 * no credential leaves for a Nodrail it isn't for. With a folder, it prints
 * that project's header, or says why it can't.
 */
export async function otelHeaders(command: Command, managed?: string) {
  if (command.args.length > 1)
    throw new UsageError("Usage: nodrail otel-headers [<project folder>]");
  const { io } = command;
  if (command.args.length === 1) {
    const folder = resolve(io.cwd, command.args[0]!);
    const { credential } = await sent(command, projectRoot(folder) ?? folder);
    header(command, credential);
    return;
  }
  const root = projectRoot(resolve(io.cwd, io.env.CLAUDE_PROJECT_DIR ?? "."));
  if (root === null) return;
  // A worktree or second checkout of a project that said yes is that project.
  const relied = relyingOnProject(io.home, root);
  const folder = managed ?? MANAGED_FOLDERS[process.platform]?.claude;
  const admin = adminEndpoint(folder);
  // Only a project that said yes here, or an organization's managed
  // settings that already send to a Nodrail.
  if (relied.length === 0 && admin === undefined) return;
  const found =
    (await connectedCredential(command, root)) ?? reportingToken(command, root);
  if (!found) return;
  const settingsFiles = [
    ...relied
      .filter((each) => each.origin === found.origin)
      .map((each) => each.path),
    ...(admin === usageEndpoint(found.origin) ? [null] : []),
  ];
  if (
    !settingsFiles.some((file) =>
      exportsTo(command, found.origin, file, folder),
    )
  )
    return;
  header(command, found.credential);
}

/** The endpoint an administrator's managed-settings files set, if any. */
function adminEndpoint(folder: string | undefined) {
  const env = claudeManaged(folder)?.env as Record<string, unknown> | undefined;
  const value = env?.OTEL_EXPORTER_OTLP_ENDPOINT;
  return typeof value === "string" ? value : undefined;
}
