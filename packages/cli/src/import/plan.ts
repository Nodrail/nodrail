import { createHash } from "node:crypto";
import {
  fromIntoFolder,
  inPlace,
  manifestText,
  writeAgents,
  type Merged,
  type Write,
} from "./resources.ts";
import { PROJECT } from "./places.ts";
import { HOST_NAMES, type Runtime } from "../setup/state.ts";
import type { Adopted } from "../setup/adopted.ts";
import type { FoundSkill, Found } from "./discover.ts";
import type { Field, FoundAgent, FoundServer } from "./hosts.ts";

/**
 * What `nodrail import` would write: nodrail.yaml, a resources file with an
 * Agent per agent found and a Team of them all with no start agent, each
 * agent's instructions, the skills they preload, and the record of the host
 * files nodrail.yaml now describes. And, said plainly, everything it can't
 * carry and every host file apply would rewrite.
 */

export const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const OPERATION = /^[a-z0-9_-]{1,64}$/;

export type ImportPlan = {
  hosts: Runtime[];
  /** Files to write, by project path. */
  files: { path: string; content: Buffer; why: string }[];
  agents: { name: string; from: string[] }[];
  skills: { name: string; from: string }[];
  /**
   * A plugin's skills no agent preloads, copied as Claude Code's own
   * project skills: the project's files, which apply and destroy leave.
   */
  projectSkills: { name: string; from: string; to: string; files: string[] }[];
  connections: { name: string; from: string }[];
  /** What can't be carried, each said: `--strict` refuses any. */
  losses: string[];
  /** Why apply rewrites each host file it takes over. */
  rewrites: string[];
  /** Host files left as they are. */
  kept: string[];
  /** What stops the import: duplicates, conflicts, bad names. */
  problems: string[];
  /** Markdown files that aren't agents, such as notes: `--strict` refuses any. */
  skipped: string[];
  /** Notes on choices made, such as which host a field was taken from. */
  notes: string[];
  /** Each file read from outside the project, and where it is. */
  outside: string[];
  /**
   * The host files and `.mcp.json` entries nodrail.yaml now describes:
   * apply may replace them while they are as they were; destroy puts them
   * back.
   */
  adoption: { adopted: Adopted; places: string[] };
};

export type ImportOptions = {
  /** Where instructions and skills are copied, from the project folder. */
  into: string;
  prefer: Runtime | null;
  /**
   * Copy every agent and skill into `into`, as import did before. Without
   * it, an agent file or skill folder already in the project, outside the
   * places nodrail writes, is referenced where it is: an Agent `from` it.
   */
  copy?: boolean;
  /**
   * Audit mode: nodrail.yaml gets `connect: { decide: local, enforce:
   * watch }`, so the hook records what the policy would deny and blocks
   * nothing, with no server.
   */
  watch?: boolean;
};

const FIELDS: Field[] = [
  "description",
  "body",
  "model",
  "effort",
  "maxTurns",
  "tools",
  "disallowedTools",
  "skills",
];

/** A field's value, as compared across hosts. */
function valueOf(agent: FoundAgent, field: Field) {
  const value = agent[field];
  if (field === "body") return (value as string).trimEnd();
  if (Array.isArray(value)) return JSON.stringify([...value].sort());
  return JSON.stringify(value);
}

/** One agent from each host's copies: equal where each can say, or a conflict. */
function mergeAgents(
  found: FoundAgent[],
  options: ImportOptions,
  plan: ImportPlan,
) {
  const groups = new Map<string, FoundAgent[]>();
  for (const agent of found)
    groups.set(agent.name, [...(groups.get(agent.name) ?? []), agent]);
  const merged: { agent: FoundAgent; copies: FoundAgent[] }[] = [];
  for (const [name, copies] of groups) {
    if (!NAME.test(name)) {
      plan.problems.push(
        `${copies.map((copy) => copy.from).join(", ")}: ${JSON.stringify(name)} isn't a Nodrail name (lowercase letters, digits, - and _). Rename the agent, then import again.`,
      );
      continue;
    }
    const byHost = new Map<Runtime, FoundAgent>();
    let duplicate = false;
    for (const copy of copies) {
      const earlier = byHost.get(copy.host);
      if (earlier) {
        plan.problems.push(
          `Two ${HOST_NAMES[copy.host]} agents are named ${name}: ${earlier.from} and ${copy.from}. Rename one, or point import at only one of them.`,
        );
        duplicate = true;
      }
      byHost.set(copy.host, copy);
    }
    if (duplicate) continue;
    const result: FoundAgent = { ...copies[0]!, losses: [] };
    const conflicts: string[] = [];
    for (const field of FIELDS) {
      const saying = copies.filter((copy) => !copy.silent.has(field));
      if (saying.length === 0) continue;
      const values = new Set(saying.map((copy) => valueOf(copy, field)));
      const preferred = saying.find((copy) => copy.host === options.prefer);
      const chosen = values.size === 1 ? saying[0]! : preferred;
      if (!chosen) {
        conflicts.push(
          `${field} (${saying.map((copy) => copy.from).join(" vs ")})`,
        );
        continue;
      }
      if (values.size > 1)
        plan.notes.push(
          `Agent ${name}: took ${field} from ${chosen.from} (--prefer ${chosen.host}); ${saying
            .filter((copy) => copy !== chosen)
            .map((copy) => copy.from)
            .join(", ")} said otherwise.`,
        );
      Object.assign(result, { [field]: chosen[field] });
    }
    if (conflicts.length > 0) {
      plan.problems.push(
        `Agent ${name} differs between hosts in ${conflicts.join("; ")}. Make them agree, or pick one with --prefer claude|codex|copilot.`,
      );
      continue;
    }
    for (const copy of copies) plan.losses.push(...copy.losses);
    merged.push({ agent: result, copies });
  }
  return merged.sort((a, b) => a.agent.name.localeCompare(b.agent.name));
}

/** The skills agents preload, found by name; the rest stay as they are. */
function chooseSkills(
  agents: FoundAgent[],
  skills: FoundSkill[],
  plan: ImportPlan,
) {
  const byName = new Map<string, FoundSkill>();
  for (const skill of skills) {
    const earlier = byName.get(skill.name);
    if (earlier && !sameFiles(earlier, skill))
      plan.problems.push(
        `Two skills are named ${skill.name} and differ: ${earlier.from} and ${skill.from}. Rename one, or point import at only one of them.`,
      );
    else if (!earlier) byName.set(skill.name, skill);
  }
  const used = new Set<string>();
  for (const agent of agents)
    agent.skills = agent.skills.filter((name) => {
      if (byName.has(name)) {
        used.add(name);
        return true;
      }
      plan.losses.push(
        `${agent.from}: skill ${name} wasn't found (point import at it with --skills); ${agent.name} won't preload it`,
      );
      return false;
    });
  for (const skill of skills)
    if (used.has(skill.name)) continue;
    else if (skill.place)
      plan.kept.push(
        `${skill.place}: no agent preloads this skill, so it stays as it is; the host keeps offering it and your policy decides who may load it`,
      );
    else if (!skill.plugin)
      plan.losses.push(
        `${skill.from}: no agent preloads skill ${skill.name}, so it isn't copied`,
      );
  return [...used].sort().map((name) => byName.get(name)!);
}

/** A folder name every system and host takes for a skill. */
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * A plugin's skills no agent preloads, copied to the project's own: the
 * person is told to uninstall the plugin, which would take them with it.
 */
function carrySkills(
  skills: FoundSkill[],
  preloaded: FoundSkill[],
  write: Write,
  plan: ImportPlan,
) {
  const done = new Map<string, string>();
  for (const skill of skills) {
    const { name, from } = skill;
    if (!skill.plugin || preloaded.some((each) => each.name === name)) continue;
    if (!SKILL_NAME.test(name)) {
      plan.losses.push(
        `${from}: its name isn't one a project skill can have (letters, digits, - and _), so it isn't copied`,
      );
      continue;
    }
    // Names that differ only in case are one folder on macOS and Windows.
    const earlier = done.get(name.toLowerCase());
    if (earlier !== undefined) {
      if (earlier !== name)
        plan.problems.push(
          `Skills ${earlier} and ${name} would share one folder on macOS and Windows. Rename one, then import again.`,
        );
      continue;
    }
    done.set(name.toLowerCase(), name);
    const to = `${PROJECT["claude-code"].skills}/${name}`;
    plan.losses.push(...skill.losses);
    for (const file of skill.files)
      write(`${to}/${file.path}`, file.content, `skill ${name}`);
    const files = skill.files.map((file) => file.path);
    plan.projectSkills.push({ name, from, to, files });
  }
  if (done.size > 0)
    plan.notes.push(
      "The project skills above are copied as they are, without execute permission, and are yours: apply and destroy leave them. Nodrail doesn't check what a skill says to do, so read each one before you commit it; your policy still decides every call it leads to.",
    );
}

const sameFiles = (a: FoundSkill, b: FoundSkill) =>
  JSON.stringify(a.files.map((f) => [f.path, digest(f.content)])) ===
  JSON.stringify(b.files.map((f) => [f.path, digest(f.content)]));

const digest = (content: Buffer) =>
  createHash("sha256").update(content).digest("hex");

/** The servers by name: the same one from several files once, else a problem. */
function uniqueServers(servers: FoundServer[], plan: ImportPlan) {
  const byName = new Map<string, FoundServer>();
  const said = (server: FoundServer) =>
    JSON.stringify([
      server.command,
      server.args,
      server.env,
      server.url,
      server.headers,
      server.bearer,
    ]);
  for (const server of servers) {
    const earlier = byName.get(server.name);
    if (!earlier) byName.set(server.name, server);
    else if (said(earlier) !== said(server))
      plan.problems.push(
        `Two MCP servers are named ${server.name} and differ: ${earlier.from} and ${server.from}. Make them agree, or point import at one with --mcp.`,
      );
  }
  return [...byName].sort(([a], [b]) => a.localeCompare(b));
}

/** The operations agents' tool lists name on a server (`mcp__<server>__<tool>`). */
function operationsOf(name: string, agents: FoundAgent[], plan: ImportPlan) {
  const operations = new Set<string>();
  const prefix = `mcp__${name}__`;
  for (const agent of agents)
    for (const tool of agent.tools ?? []) {
      if (!tool.startsWith(prefix)) continue;
      const operation = tool.slice(prefix.length);
      if (OPERATION.test(operation)) operations.add(operation);
      else
        plan.losses.push(
          `${agent.from}: tool ${tool} isn't a name Nodrail rules can say`,
        );
    }
  return [...operations].sort();
}

/** One server as a connection, or null with the reason said. */
function connectionOf(
  name: string,
  server: FoundServer,
  agents: FoundAgent[],
  plan: ImportPlan,
) {
  plan.losses.push(...server.losses);
  if (server.command === null && server.url === null) return null;
  if (!NAME.test(name)) {
    plan.losses.push(
      `${server.from}: server ${name} isn't a Nodrail name, so it isn't carried`,
    );
    return null;
  }
  const operations = operationsOf(name, agents, plan);
  if (operations.length === 0) {
    plan.losses.push(
      `${server.from}: server ${name} isn't carried. A Nodrail connection lists the tools agents may call, and no agent's tools name one (mcp__${name}__<tool>). Add it under connections in nodrail.yaml with its operations.`,
    );
    return null;
  }
  const declared = Object.fromEntries(operations.map((op) => [op, {}]));
  if (server.url !== null)
    return {
      url: server.url,
      ...(server.bearer ? { bearer: server.bearer } : {}),
      ...(Object.keys(server.headers).length
        ? { headers: server.headers }
        : {}),
      operations: declared,
    };
  return {
    command: server.command,
    ...(server.args.length ? { args: server.args } : {}),
    ...(Object.keys(server.env).length ? { env: server.env } : {}),
    operations: declared,
  };
}

/**
 * Each MCP server as a connection, the `.mcp.json` entries taken over, and
 * for each file whether every server in it was carried whole.
 */
function connectionsOf(
  servers: FoundServer[],
  agents: FoundAgent[],
  plan: ImportPlan,
) {
  const connections: Record<string, unknown> = {};
  const entries: Record<string, unknown> = {};
  const whole = new Map<string, boolean>();
  for (const [name, server] of uniqueServers(servers, plan)) {
    const connection = connectionOf(name, server, agents, plan);
    whole.set(
      server.from,
      (whole.get(server.from) ?? true) &&
        connection !== null &&
        server.losses.length === 0,
    );
    if (connection === null) continue;
    connections[name] = connection;
    if (server.from === ".mcp.json") entries[name] = server.entry;
    plan.connections.push({ name, from: server.from });
  }
  return { connections, entries, whole };
}

/**
 * Each host file nodrail.yaml now describes, which apply may replace and
 * destroy puts back. Codex's config and Copilot's mcp.json are written
 * whole by apply: taken over only when import carried everything in them.
 */
function adoptedPlaces(
  carried: {
    merged: Merged;
    skills: FoundSkill[];
    whole: Map<string, boolean>;
  },
  found: Found,
  plan: ImportPlan,
) {
  const { merged, skills, whole } = carried;
  const places = merged.flatMap(({ copies }) =>
    copies.flatMap((copy) => (copy.place ? [copy.place] : [])),
  );
  for (const skill of skills)
    if (skill.place)
      places.push(...skill.files.map((file) => `${skill.place}/${file.path}`));
  for (const [from, done] of whole) {
    if (from !== ".github/mcp.json" && from !== ".codex/config.toml") continue;
    if (!done)
      plan.losses.push(
        `${from}: apply writes this file whole and stops on yours, since it holds servers import couldn't carry. Move them out, or add them to nodrail.yaml.`,
      );
    else if (!(from === ".codex/config.toml" && found.codexConfigOther))
      places.push(from);
  }
  return places;
}

export function importPlan(found: Found, options: ImportOptions): ImportPlan {
  const plan: ImportPlan = {
    hosts: found.hosts,
    files: [],
    agents: [],
    skills: [],
    projectSkills: [],
    connections: [],
    losses: [...found.pluginLosses],
    rewrites: [],
    kept: found.kept.map((kept) => `${kept.from}: ${kept.why}`),
    problems: [...found.unreadable],
    skipped: [...found.skipped],
    notes: [...found.notes],
    outside: [...found.outside],
    adoption: {
      adopted: { adopted: 1, files: {}, mcpServers: {} },
      places: [],
    },
  };
  const { into } = options;
  const merged = mergeAgents(found.agents, options, plan);
  const agents = merged.map((each) => each.agent);
  const skills = chooseSkills(agents, found.skills, plan);
  const { connections, entries, whole } = connectionsOf(
    found.servers,
    agents,
    plan,
  );
  if (found.codexConfigOther)
    plan.losses.push(
      `${found.codexConfigOther.from} holds ${found.codexConfigOther.keys.join(", ")}, besides MCP servers. apply writes that file for Codex and stops on yours: move those settings to your user config (~/.codex/config.toml) first`,
    );
  const write: Write = (path, content, why) =>
    plan.files.push({
      path,
      content: Buffer.isBuffer(content) ? content : Buffer.from(content),
      why,
    });
  const refs = new Map<string, string>();
  for (const skill of skills)
    if (inPlace(skill.real, options))
      refs.set(skill.name, fromIntoFolder(into, skill.real!));
    else {
      refs.set(skill.name, `./skills/${skill.name}`);
      plan.losses.push(...skill.losses);
      for (const file of skill.files)
        write(
          `${into}/skills/${skill.name}/${file.path}`,
          file.content,
          `skill ${skill.name}`,
        );
    }
  carrySkills(found.skills, skills, write, plan);
  writeAgents(merged, { ...options, skills: refs }, write, plan);
  for (const skill of skills)
    plan.skills.push({ name: skill.name, from: skill.from });
  write(
    "nodrail.yaml",
    manifestText(found.hosts, into, connections, options.watch === true),
    "the project",
  );
  plan.adoption = {
    adopted: { adopted: 1, files: {}, mcpServers: entries },
    places: adoptedPlaces({ merged, skills, whole }, found, plan),
  };
  return plan;
}
