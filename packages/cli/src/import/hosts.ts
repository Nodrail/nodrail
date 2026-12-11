import {
  isNotAgent,
  readAgentSource,
  type Effort,
  type NotAgent,
  type SourceAgent,
} from "@nodrail/sdk/yaml";
import { parse as parseToml } from "smol-toml";
import type { Runtime } from "../setup/state.ts";
import type { SourceFile } from "./sources.ts";

/**
 * Each host's own agent and MCP files, read into what Nodrail's grammar
 * can say. Whatever it can't is named in `losses`, never dropped quietly.
 * Formats, as each host documents them:
 * - Claude Code: `.claude/agents/<name>.md`, YAML frontmatter (name,
 *   description, tools and disallowedTools as comma-separated names or a
 *   list, model, effort, skills…) over the instructions; `.mcp.json`.
 * - Codex: `.codex/agents/<name>.toml` (name, description,
 *   developer_instructions, model, model_reasoning_effort…); MCP servers
 *   in `config.toml` under `[mcp_servers.<id>]`.
 * - Copilot: `.github/agents/<name>.agent.md`, YAML frontmatter (name,
 *   description, tools in Copilot's names, model…) over the instructions;
 *   `.github/mcp.json`.
 */

export { isNotAgent, type Effort, type NotAgent };

export type FoundAgent = {
  host: Runtime;
  /** Where it was read, as shown to the person. */
  from: string;
  /** The project path apply writes it to, when it was read from there. */
  place: string | null;
  /** Its real path in the project, links followed, or null when outside. */
  real: string | null;
  name: string;
  description: string | null;
  /** The instructions, exactly as written after the frontmatter. */
  body: string;
  model: string | null;
  effort: Effort | null;
  maxTurns: number | null;
  tools: string[] | null;
  disallowedTools: string[] | null;
  /** The skills it preloads, by name (Claude Code only). */
  skills: string[];
  /** Its tools were renamed for the connections a plugin's servers became. */
  renamedTools?: boolean;
  /** The fields this host can't say, which are unknown rather than unset. */
  silent: ReadonlySet<Field>;
  losses: string[];
};

export type Field =
  | "description"
  | "body"
  | "model"
  | "effort"
  | "maxTurns"
  | "tools"
  | "disallowedTools"
  | "skills";

/** What each host can't express in an agent file: unknown, not different. */
const SILENT: Record<Runtime, Field[]> = {
  "claude-code": [],
  codex: ["tools", "disallowedTools", "skills", "maxTurns"],
  copilot: ["effort", "disallowedTools", "skills", "model", "maxTurns"],
};

export type FoundServer = {
  host: Runtime;
  from: string;
  name: string;
  /** The entry as the host had it, when it came from `.mcp.json`. */
  entry: unknown;
  command: string | null;
  args: string[];
  /** Each variable by the name it is read from: values are never copied. */
  env: Record<string, { fromEnv: string }>;
  losses: string[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value : null;

/**
 * Why a field an agent file has isn't carried, where there is more to say
 * than that the Agent has no place for it.
 */
const WHY_NOT: Record<string, string> = {
  permissionMode:
    "what an agent may do is your policy's to decide, on every call, so the host's permission mode isn't carried",
  hooks:
    "an agent's own hooks aren't carried; put what they check in rules or checks, which the policy hook runs for every agent",
  mcpServers:
    "an agent's own MCP servers aren't carried; declare them under connections, with the operations agents may call",
};

const lossOf = (from: string, key: string) =>
  `${from}: ${key} has no place in a Nodrail Agent${WHY_NOT[key] ? `: ${WHY_NOT[key]}` : ""}`;

/** An agent file read by the SDK's adapter, as import shows it. */
function found(
  host: Runtime,
  file: SourceFile,
  read: SourceAgent | NotAgent | string,
): FoundAgent | NotAgent | string {
  if (typeof read === "string" || isNotAgent(read)) return read;
  return {
    host,
    from: file.shown,
    place: null,
    real: null,
    name: read.name,
    description: read.description,
    body: read.body,
    model: read.model,
    effort: read.effort,
    maxTurns: read.maxTurns,
    tools: read.tools,
    disallowedTools: read.disallowedTools,
    skills: read.skills,
    silent: new Set(SILENT[host]),
    losses: [
      ...read.unknown.map((key) => lossOf(file.shown, key)),
      ...read.issues,
    ],
  };
}

const sourceText = (file: SourceFile) => file.content.toString("utf8");

/** A Claude Code agent file. */
export const claudeAgent = (file: SourceFile) =>
  found(
    "claude-code",
    file,
    readAgentSource("claude-agent/v1", sourceText(file), file.shown),
  );

/** A Codex custom agent file. */
export const codexAgent = (file: SourceFile) =>
  found(
    "codex",
    file,
    readAgentSource("codex-agent/v1", sourceText(file), file.shown),
  );

/** A Copilot custom agent file. */
export const copilotAgent = (file: SourceFile) =>
  found(
    "copilot",
    file,
    readAgentSource("copilot-agent/v1", sourceText(file), file.shown),
  );

/** `${VAR}` and `$VAR`, the forms hosts read from the environment. */
const ENV_REF = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/;

/** One MCP server entry, from any host's JSON or TOML. */
function server(
  host: Runtime,
  from: string,
  name: string,
  entry: unknown,
): FoundServer {
  const at = `${from}: server ${name}`;
  const base = { host, from, name, entry, args: [], env: {} };
  if (!isRecord(entry))
    return { ...base, command: null, losses: [`${at} isn't an object`] };
  const command = text(entry.command);
  if (command === null)
    return {
      ...base,
      command,
      losses: [
        `${at} ${text(entry.url) ? "is a remote server" : "has no command"}; a Nodrail connection runs a local command, so it isn't carried`,
      ],
    };
  const losses = serverExtras(entry, at);
  return {
    ...base,
    command,
    args: Array.isArray(entry.args)
      ? entry.args.filter((arg): arg is string => typeof arg === "string")
      : [],
    env: envOf(entry, at, losses),
    losses,
  };
}

/** Each variable by the name it is read from: a written-in value never copied. */
function envOf(entry: Record<string, unknown>, at: string, losses: string[]) {
  const env: Record<string, { fromEnv: string }> = {};
  for (const [key, value] of Object.entries(
    isRecord(entry.env) ? entry.env : {},
  )) {
    const ref = typeof value === "string" ? ENV_REF.exec(value) : null;
    env[key] = { fromEnv: ref?.[1] ?? key };
    if (!ref)
      losses.push(
        `${at}: ${key} had a value written in; Nodrail never copies one, and reads it from the environment variable ${key}`,
      );
  }
  for (const each of Array.isArray(entry.env_vars) ? entry.env_vars : [])
    if (typeof each === "string") env[each] = { fromEnv: each };
  return env;
}

/** What a server entry says that a Nodrail connection has no place for. */
function serverExtras(entry: Record<string, unknown>, at: string) {
  const known = ["command", "args", "env", "type", "env_vars", "tools"];
  const losses = Object.keys(entry)
    .filter((key) => !known.includes(key))
    .map((key) => `${at}: ${key} has no place in a Nodrail connection`);
  if (![undefined, "stdio", "local"].includes(entry.type as string))
    losses.push(
      `${at} is a ${JSON.stringify(entry.type)} server; Nodrail connections run a local command`,
    );
  return losses;
}

/** The servers in `.mcp.json` or Copilot's `mcp.json`. */
export function jsonServers(
  host: Runtime,
  file: SourceFile,
): FoundServer[] | string {
  let value: unknown;
  try {
    value = JSON.parse(file.content.toString("utf8"));
  } catch {
    return `${file.shown}: it isn't valid JSON`;
  }
  const servers = isRecord(value)
    ? (value.mcpServers ?? value.servers)
    : undefined;
  if (!isRecord(servers)) return [];
  return Object.entries(servers).map(([name, entry]) =>
    server(host, file.shown, name, entry),
  );
}

/** The servers a Codex `config.toml` declares, and what else it holds. */
export function codexConfig(file: SourceFile) {
  let fields: Record<string, unknown>;
  try {
    fields = parseToml(file.content.toString("utf8"));
  } catch {
    return `${file.shown}: it isn't valid TOML`;
  }
  const servers = isRecord(fields.mcp_servers) ? fields.mcp_servers : {};
  return {
    servers: Object.entries(servers).map(([name, entry]) =>
      server("codex", file.shown, name, entry),
    ),
    other: Object.keys(fields).filter((key) => key !== "mcp_servers"),
  };
}
