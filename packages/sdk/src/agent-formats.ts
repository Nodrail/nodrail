import { parse as parseToml } from "smol-toml";
import { parseDocument } from "yaml";
import {
  AGENT_EFFORTS,
  AGENT_FORMATS,
  type AgentFormat,
} from "./project-resources.ts";

export { AGENT_FORMATS, type AgentFormat };

/**
 * Each host's own agent file, read into the canonical Agent's fields. These
 * are the input adapters behind an Agent's `from` and `nodrail import`: what
 * a format can't say is named, never dropped quietly. Formats, as each host
 * documents them:
 * - `claude-agent/v1`: Claude Code's `.claude/agents/<name>.md`, YAML
 *   frontmatter (name, description, tools and disallowedTools as
 *   comma-separated names or a list, model, effort, skills) over the
 *   instructions.
 * - `codex-agent/v1`: Codex's `.codex/agents/<name>.toml` (name,
 *   description, developer_instructions, model, model_reasoning_effort).
 * - `copilot-agent/v1`: Copilot's `.github/agents/<name>.agent.md`, YAML
 *   frontmatter (name, description, tools in Copilot's names, model) over
 *   the instructions. Copilot's model names aren't carried.
 */
export type Effort = (typeof AGENT_EFFORTS)[number];

/** An agent file's fields, as the canonical Agent says them. */
export type SourceAgent = {
  /** The name the file gives, or its file name. */
  name: string;
  description: string | null;
  /** The instructions, exactly as written. */
  body: string;
  model: string | null;
  effort: Effort | null;
  /** The most turns it takes (Claude Code's `maxTurns`). */
  maxTurns: number | null;
  tools: string[] | null;
  disallowedTools: string[] | null;
  /** The skills it preloads, by name. */
  skills: string[];
  /** Each field the format has that the Agent has no place for. */
  unknown: string[];
  /** Each value that can't be carried as written, said whole. */
  issues: string[];
};

/** A file that isn't an agent at all, such as notes kept beside agents. */
export type NotAgent = { notAgent: string };

export const isNotAgent = (value: unknown): value is NotAgent =>
  typeof value === "object" && value !== null && "notAgent" in value;

/** The largest agent file read, in bytes. */
export const MAX_AGENT_BYTES = 1_000_000;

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
function frontmatter(source: string) {
  const unmarked = source.replace(/^﻿/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(unmarked);
  if (!match) return { fields: null, body: unmarked, raw: "" };
  const raw = match[1]!;
  const doc = parseDocument(raw, { uniqueKeys: true });
  if (doc.errors.length > 0)
    return { fields: "invalid" as const, body: "", raw };
  const value: unknown = doc.toJS();
  return {
    fields: isRecord(value) ? value : value == null ? {} : ("invalid" as const),
    body: unmarked.slice(match[0].length),
    raw,
  };
}

/** Whether unreadable frontmatter still has a top-level name or description. */
const NAMES_AGENT = /^(?:name|description)[ \t]*:/m;

function effortOf(value: unknown, issues: string[], from: string) {
  if (value === undefined || value === null) return null;
  if (
    typeof value === "string" &&
    (AGENT_EFFORTS as readonly string[]).includes(value)
  )
    return value as Effort;
  issues.push(
    `${from}: effort ${JSON.stringify(value)} isn't one Nodrail knows (${AGENT_EFFORTS.join(", ")})`,
  );
  return null;
}

function maxTurnsOf(value: unknown, issues: string[], from: string) {
  if (value === undefined || value === null) return null;
  if (
    Number.isInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= 10000
  )
    return value as number;
  issues.push(
    `${from}: maxTurns ${JSON.stringify(value)} isn't a whole number from 1 to 10000`,
  );
  return null;
}

const unknownOf = (fields: Record<string, unknown>, known: readonly string[]) =>
  Object.keys(fields).filter((key) => !known.includes(key));

/** The agent's name from its file name, without the host's suffix. */
const fileName = (from: string) =>
  from
    .split("/")
    .pop()!
    .replace(/(\.agent)?\.(md|toml)$/, "");

/**
 * A Markdown agent file's frontmatter and body; why it can't be read; or
 * that it isn't an agent: no frontmatter, or one with neither a name nor a
 * description, readable or not.
 */
function markdownAgent(source: string, from: string) {
  const { fields, body, raw } = frontmatter(source);
  if (fields === null)
    return { notAgent: `${from}: no frontmatter` } satisfies NotAgent;
  // Unreadable frontmatter is an agent's broken file when it names one;
  // otherwise it is a note's, such as a page with its own front matter.
  if (fields === "invalid")
    return NAMES_AGENT.test(raw)
      ? `${from}: its frontmatter isn't valid YAML`
      : ({
          notAgent: `${from}: its frontmatter can't be read, and has no name or description`,
        } satisfies NotAgent);
  if (fields.name == null && fields.description == null)
    return {
      notAgent: `${from}: its frontmatter has neither a name nor a description`,
    } satisfies NotAgent;
  return { fields, body };
}

function claudeAgent(
  source: string,
  from: string,
): SourceAgent | NotAgent | string {
  const read = markdownAgent(source, from);
  if (typeof read === "string" || isNotAgent(read)) return read;
  const { fields, body } = read;
  const issues: string[] = [];
  const tools = toolList(fields.tools);
  const disallowed = toolList(fields.disallowedTools);
  for (const [key, value] of [
    ["tools", tools],
    ["disallowedTools", disallowed],
  ] as const)
    if (value === "invalid")
      issues.push(`${from}: ${key} isn't a list of tool names`);
  const skills = Array.isArray(fields.skills)
    ? fields.skills.filter((item): item is string => typeof item === "string")
    : typeof fields.skills === "string"
      ? fields.skills
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean)
      : [];
  if (fields.model !== undefined && text(fields.model) === null)
    issues.push(`${from}: model isn't a name`);
  return {
    name: text(fields.name) ?? fileName(from),
    description: text(fields.description),
    body,
    model: text(fields.model),
    effort: effortOf(fields.effort, issues, from),
    maxTurns: maxTurnsOf(fields.maxTurns, issues, from),
    tools: tools === "invalid" ? null : tools,
    disallowedTools: disallowed === "invalid" ? null : disallowed,
    skills,
    unknown: unknownOf(fields, [
      "name",
      "description",
      "tools",
      "disallowedTools",
      "model",
      "effort",
      "skills",
      "maxTurns",
    ]),
    issues,
  };
}

function codexAgent(source: string, from: string): SourceAgent | string {
  let fields: Record<string, unknown>;
  try {
    fields = parseToml(source);
  } catch {
    return `${from}: it isn't valid TOML`;
  }
  const issues: string[] = [];
  return {
    name: text(fields.name) ?? fileName(from),
    description: text(fields.description),
    body:
      typeof fields.developer_instructions === "string"
        ? fields.developer_instructions
        : "",
    model: text(fields.model),
    effort: effortOf(fields.model_reasoning_effort, issues, from),
    maxTurns: null,
    tools: null,
    disallowedTools: null,
    skills: [],
    unknown: unknownOf(fields, [
      "name",
      "description",
      "developer_instructions",
      "model",
      "model_reasoning_effort",
    ]),
    issues,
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

function copilotAgent(
  source: string,
  from: string,
): SourceAgent | NotAgent | string {
  const read = markdownAgent(source, from);
  if (typeof read === "string" || isNotAgent(read)) return read;
  const { fields, body } = read;
  const issues: string[] = [];
  if (fields.model !== undefined)
    issues.push(
      `${from}: model ${JSON.stringify(fields.model)} is a Copilot model name; Nodrail doesn't carry it to the other hosts`,
    );
  const listed = toolList(fields.tools);
  let tools: string[] | null = null;
  if (listed === "invalid")
    issues.push(`${from}: tools isn't a list of tool names`);
  else if (listed !== null) {
    const mapped = fromCopilotTools(listed, from);
    tools = mapped.names;
    issues.push(...mapped.losses);
  }
  return {
    name: text(fields.name) ?? fileName(from),
    description: text(fields.description),
    body,
    model: null,
    effort: null,
    maxTurns: null,
    tools,
    disallowedTools: null,
    skills: [],
    unknown: unknownOf(fields, ["name", "description", "tools", "model"]),
    issues,
  };
}

/**
 * One agent file, in the format given, as the canonical Agent's fields;
 * that it isn't an agent; or why it can't be read. Pure: it reads only
 * the text it is given. `from` names the file in messages.
 */
export function readAgentSource(
  format: AgentFormat,
  source: string,
  from: string,
): SourceAgent | NotAgent | string {
  if (new TextEncoder().encode(source).length > MAX_AGENT_BYTES)
    return `${from}: it is over 1 MB, more than an agent file holds`;
  if (format === "claude-agent/v1") return claudeAgent(source, from);
  if (format === "codex-agent/v1") return codexAgent(source, from);
  return copilotAgent(source, from);
}

/** The format a host's agent file is in, by its name: null when none. */
export function formatOfFile(path: string): AgentFormat | null {
  if (path.endsWith(".agent.md")) return "copilot-agent/v1";
  if (path.endsWith(".md")) return "claude-agent/v1";
  if (path.endsWith(".toml")) return "codex-agent/v1";
  return null;
}
