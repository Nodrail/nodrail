import { createHash } from "node:crypto";
import { stringify } from "yaml";
import { RESOURCE_API } from "@nodrail/sdk/yaml";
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
};

const FIELDS: Field[] = [
  "description",
  "body",
  "model",
  "effort",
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
    if (!used.has(skill.name) && skill.place)
      plan.kept.push(
        `${skill.place}: no agent preloads this skill, so it stays as it is; the host keeps offering it and your policy decides who may load it`,
      );
    else if (!used.has(skill.name))
      plan.losses.push(
        `${skill.from}: no agent preloads skill ${skill.name}, so it isn't copied`,
      );
  return [...used].sort().map((name) => byName.get(name)!);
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
    JSON.stringify([server.command, server.args, server.env]);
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
  if (server.command === null) return null;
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
  return {
    command: server.command,
    ...(server.args.length ? { args: server.args } : {}),
    ...(Object.keys(server.env).length ? { env: server.env } : {}),
    operations: Object.fromEntries(operations.map((op) => [op, {}])),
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

/** Where a project path is, from a file in `into`. */
const fromInto = (into: string, path: string) =>
  `./${path.slice(into.length + 1)}`;

const resource = (kind: string, name: string, spec: object) => ({
  apiVersion: RESOURCE_API,
  kind,
  metadata: { name },
  spec,
});

/** An Agent resource with only the fields it has. */
const agentResource = (agent: FoundAgent, instructions: string) =>
  resource("Agent", agent.name, {
    ...(agent.description ? { description: agent.description } : {}),
    instructions,
    ...(agent.skills.length
      ? { skills: agent.skills.map((name) => `./skills/${name}`) }
      : {}),
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.effort ? { effort: agent.effort } : {}),
    ...(agent.tools ? { tools: agent.tools } : {}),
    ...(agent.disallowedTools
      ? { disallowedTools: agent.disallowedTools }
      : {}),
  });

type Merged = { agent: FoundAgent; copies: FoundAgent[] }[];

type Write = (path: string, content: string | Buffer, why: string) => void;

/** Each agent's instructions and the resources file, with its Team. */
function writeAgents(
  merged: Merged,
  into: string,
  write: Write,
  plan: ImportPlan,
) {
  const resources: unknown[] = [];
  for (const { agent, copies } of merged) {
    const instructions = `${into}/${agent.name}.md`;
    write(instructions, agent.body, `instructions of ${agent.name}`);
    resources.push(agentResource(agent, fromInto(into, instructions)));
    plan.agents.push({
      name: agent.name,
      from: copies.map((copy) => copy.from),
    });
    for (const copy of copies)
      if (copy.place !== null)
        plan.rewrites.push(
          `${copy.place}: apply rewrites it from nodrail.yaml, with a header naming its source${agent.description ? "" : " and a description"}; ${copy.host === "claude-code" ? "its fields and instructions stay the same" : "the fields Nodrail carries stay the same"}. nodrail destroy puts your file back.`,
        );
  }
  if (merged.length > 0)
    resources.push(
      resource("Team", "imported", {
        members: merged.map(({ agent }) => agent.name),
        handoffs: [],
      }),
    );
  write(
    `${into}/agents.yaml`,
    `# Written by nodrail import. Yours to edit: plan and apply read it.\n${resources
      .map((each) => stringify(each, { lineWidth: 0 }))
      .join("---\n")}`,
    "the Agents and their Team",
  );
}

/** nodrail.yaml: the hosts found, the resources, the connections. */
function manifestText(hosts: Runtime[], into: string, connections: object) {
  const manifest = {
    kind: "nodrail.project/v1",
    ...(hosts.length === 1
      ? { runtime: hosts[0] }
      : hosts.length > 1
        ? { runtimes: hosts }
        : {}),
    resources: `./${into}/agents.yaml`,
    ...(Object.keys(connections).length ? { connections } : {}),
  };
  return `# Written by nodrail import. Add a policy with nodrail add, then run nodrail plan.\n${stringify(manifest, { lineWidth: 0 })}`;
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
    connections: [],
    losses: [],
    rewrites: [],
    kept: found.kept.map((kept) => `${kept.from}: ${kept.why}`),
    problems: [...found.unreadable],
    skipped: [...found.skipped],
    notes: [...found.notes],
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
  writeAgents(merged, into, write, plan);
  for (const skill of skills) {
    for (const file of skill.files)
      write(
        `${into}/skills/${skill.name}/${file.path}`,
        file.content,
        `skill ${skill.name}`,
      );
    plan.skills.push({ name: skill.name, from: skill.from });
  }
  write(
    "nodrail.yaml",
    manifestText(found.hosts, into, connections),
    "the project",
  );
  plan.adoption = {
    adopted: { adopted: 1, files: {}, mcpServers: entries },
    places: adoptedPlaces({ merged, skills, whole }, found, plan),
  };
  return plan;
}
