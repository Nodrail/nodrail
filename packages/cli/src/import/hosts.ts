import { AGENT_EFFORTS } from "@nodrail/sdk/yaml";
import { parse as parseToml } from "smol-toml";
import { parseDocument } from "yaml";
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

export type Effort = (typeof AGENT_EFFORTS)[number];

export type FoundAgent = {
  host: Runtime;
  /** Where it was read, as shown to the person. */
  from: string;
  /** The project path apply writes it to, when it was read from there. */
  place: string | null;
  name: string;
  description: string | null;
  /** The instructions, exactly as written after the frontmatter. */
  body: string;
  model: string | null;
  effort: Effort | null;
  tools: string[] | null;
  disallowedTools: string[] | null;
  /** The skills it preloads, by name (Claude Code only). */
  skills: string[];
  /** The fields this host can't say, which are unknown rather than unset. */
  silent: ReadonlySet<Field>;
  losses: string[];
};

export type Field =
  | "description"
  | "body"
  | "model"
  | "effort"
  | "tools"
  | "disallowedTools"
  | "skills";

/** What each host can't express in an agent file: unknown, not different. */
const SILENT: Record<Runtime, Field[]> = {
  "claude-code": [],
  codex: ["tools", "disallowedTools", "skills"],
  copilot: ["effort", "disallowedTools", "skills", "model"],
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

/** A tool list as written: comma-separated names, or a list of them. */
function toolList(value: unknown): string[] | null | "invalid" {
  if (value === undefined || value === null) return null;
  if (typeof value === "string")
    return value
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
  if (Array.isArray(value) && value.every((item) => typeof item === "string"))
    return value.map((name) => name.trim()).filter(Boolean);
  return "invalid";
}

/** Splits `---` YAML frontmatter from the body, keeping the body exact. */
function frontmatter(file: SourceFile) {
  const source = file.content.toString("utf8").replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match) return { fields: null, body: source };
  const doc = parseDocument(match[1]!, { uniqueKeys: true });
  if (doc.errors.length > 0) return { fields: "invalid" as const, body: "" };
  const value: unknown = doc.toJS();
  return {
    fields: isRecord(value) ? value : value == null ? {} : ("invalid" as const),
    body: source.slice(match[0].length),
  };
}

const effortOf = (value: unknown, losses: string[], from: string) => {
  if (value === undefined || value === null) return null;
  if (
    typeof value === "string" &&
    (AGENT_EFFORTS as readonly string[]).includes(value)
  )
    return value as Effort;
  losses.push(
    `${from}: effort ${JSON.stringify(value)} isn't one Nodrail knows (${AGENT_EFFORTS.join(", ")})`,
  );
  return null;
};

const unknownFields = (
  fields: Record<string, unknown>,
  known: readonly string[],
  from: string,
) =>
  Object.keys(fields)
    .filter((key) => !known.includes(key))
    .map((key) => `${from}: ${key} has no place in a Nodrail Agent`);

const fileName = (from: string) =>
  from
    .split("/")
    .pop()!
    .replace(/(\.agent)?\.(md|toml)$/, "");

/**
 * A Markdown file that isn't an agent at all: no frontmatter, or one with
 * neither a name nor a description, as notes kept beside agents have.
 * import skips it and says so; `--strict` refuses it.
 */
export type NotAgent = { notAgent: string };

export const isNotAgent = (value: unknown): value is NotAgent =>
  typeof value === "object" && value !== null && "notAgent" in value;

/**
 * A Markdown agent file's frontmatter and body, with each field it has no
 * place for named; why it can't be read; or that it isn't an agent.
 */
function markdownAgent(file: SourceFile, known: readonly string[]) {
  const { fields, body } = frontmatter(file);
  if (fields === null)
    return { notAgent: `${file.shown}: no frontmatter` } satisfies NotAgent;
  if (fields === "invalid")
    return `${file.shown}: its frontmatter isn't valid YAML`;
  if (fields.name == null && fields.description == null)
    return {
      notAgent: `${file.shown}: its frontmatter has neither a name nor a description`,
    } satisfies NotAgent;
  return { fields, body, losses: unknownFields(fields, known, file.shown) };
}

/** A Claude Code agent file. */
export function claudeAgent(file: SourceFile): FoundAgent | NotAgent | string {
  const read = markdownAgent(file, [
    "name",
    "description",
    "tools",
    "disallowedTools",
    "model",
    "effort",
    "skills",
  ]);
  if (typeof read === "string" || isNotAgent(read)) return read;
  const { fields, body, losses } = read;
  const tools = toolList(fields.tools);
  const disallowed = toolList(fields.disallowedTools);
  for (const [key, value] of [
    ["tools", tools],
    ["disallowedTools", disallowed],
  ] as const)
    if (value === "invalid")
      losses.push(`${file.shown}: ${key} isn't a list of tool names`);
  const skills = Array.isArray(fields.skills)
    ? fields.skills.filter((item): item is string => typeof item === "string")
    : typeof fields.skills === "string"
      ? fields.skills
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean)
      : [];
  if (fields.model !== undefined && text(fields.model) === null)
    losses.push(`${file.shown}: model isn't a name`);
  return {
    host: "claude-code",
    from: file.shown,
    place: null,
    name: text(fields.name) ?? fileName(file.shown),
    description: text(fields.description),
    body,
    model: text(fields.model),
    effort: effortOf(fields.effort, losses, file.shown),
    tools: tools === "invalid" ? null : tools,
    disallowedTools: disallowed === "invalid" ? null : disallowed,
    skills,
    silent: new Set(SILENT["claude-code"]),
    losses,
  };
}

/** A Codex custom agent file. */
export function codexAgent(file: SourceFile): FoundAgent | string {
  let fields: Record<string, unknown>;
  try {
    fields = parseToml(file.content.toString("utf8"));
  } catch {
    return `${file.shown}: it isn't valid TOML`;
  }
  const losses = unknownFields(
    fields,
    [
      "name",
      "description",
      "developer_instructions",
      "model",
      "model_reasoning_effort",
    ],
    file.shown,
  );
  return {
    host: "codex",
    from: file.shown,
    place: null,
    name: text(fields.name) ?? fileName(file.shown),
    description: text(fields.description),
    body:
      typeof fields.developer_instructions === "string"
        ? fields.developer_instructions
        : "",
    model: text(fields.model),
    effort: effortOf(fields.model_reasoning_effort, losses, file.shown),
    tools: null,
    disallowedTools: null,
    skills: [],
    silent: new Set(SILENT.codex),
    losses,
  };
}

/** Copilot's tool aliases, as the Claude Code names apply writes back. */
const COPILOT_TOOLS: Record<string, string[]> = {
  execute: ["Bash"],
  shell: ["Bash"],
  bash: ["Bash"],
  read: ["Read"],
  edit: ["Edit", "Write"],
  write: ["Write"],
  search: ["Grep", "Glob"],
  grep: ["Grep"],
  glob: ["Glob"],
  agent: ["Agent"],
  "custom-agent": ["Agent"],
  task: ["Task"],
  web: ["WebSearch", "WebFetch"],
  websearch: ["WebSearch"],
  webfetch: ["WebFetch"],
  todo: ["TodoWrite"],
  todowrite: ["TodoWrite"],
  multiedit: ["MultiEdit"],
  notebookedit: ["NotebookEdit"],
  notebookread: ["NotebookRead"],
};

/** Copilot tool names as Claude Code's, which Copilot also takes. */
export function fromCopilotTools(tools: readonly string[], from: string) {
  const names: string[] = [];
  const losses: string[] = [];
  for (const tool of tools) {
    const server = /^([A-Za-z0-9_.-]+)\/(\*|[A-Za-z0-9_.-]+)$/.exec(tool);
    const known = COPILOT_TOOLS[tool.toLowerCase()];
    if (tool === "*") return { names: null, losses };
    if (server)
      names.push(
        server[2] === "*"
          ? `mcp__${server[1]}`
          : `mcp__${server[1]}__${server[2]}`,
      );
    else if (known) names.push(...known);
    else
      losses.push(
        `${from}: tool ${tool} has no Claude Code name, so it isn't carried`,
      );
  }
  return { names: [...new Set(names)], losses };
}

/** A Copilot custom agent file. */
export function copilotAgent(file: SourceFile): FoundAgent | NotAgent | string {
  const read = markdownAgent(file, ["name", "description", "tools", "model"]);
  if (typeof read === "string" || isNotAgent(read)) return read;
  const { fields, body, losses } = read;
  if (fields.model !== undefined)
    losses.push(
      `${file.shown}: model ${JSON.stringify(fields.model)} is a Copilot model name; Nodrail doesn't carry it to the other hosts`,
    );
  const listed = toolList(fields.tools);
  let tools: string[] | null = null;
  if (listed === "invalid")
    losses.push(`${file.shown}: tools isn't a list of tool names`);
  else if (listed !== null) {
    const mapped = fromCopilotTools(listed, file.shown);
    tools = mapped.names;
    losses.push(...mapped.losses);
  }
  return {
    host: "copilot",
    from: file.shown,
    place: null,
    name: text(fields.name) ?? fileName(file.shown),
    description: text(fields.description),
    body,
    model: null,
    effort: null,
    tools,
    disallowedTools: null,
    skills: [],
    silent: new Set(SILENT.copilot),
    losses,
  };
}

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
