import { posix } from "node:path";
import { stringify } from "yaml";
import {
  isWrittenPlace,
  RESOURCE_API,
  type AgentFormat,
} from "@nodrail/sdk/yaml";
import type { Runtime } from "../setup/state.ts";
import type { FoundAgent } from "./hosts.ts";
import type { ImportOptions, ImportPlan } from "./plan.ts";

/**
 * The resources import writes: each Agent read from its own file where it
 * is (\`from\`), or written out with its instructions copied in, and the
 * Team of them all.
 */

const FORMATS: Record<Runtime, AgentFormat> = {
  "claude-code": "claude-agent/v1",
  codex: "codex-agent/v1",
  copilot: "copilot-agent/v1",
};

/** Whether a project path can be read where it is, not copied. */
export const inPlace = (real: string | null, options: ImportOptions) =>
  options.copy !== true && real !== null && !isWrittenPlace(real);

/** A project path as written in `into`'s resource file. */
export const fromIntoFolder = (into: string, path: string) => {
  const ref = posix.relative(into, path);
  return ref.startsWith("..") ? ref : `./${ref}`;
};

/** Where a project path is, from a file in `into`. */
const fromInto = (into: string, path: string) =>
  `./${path.slice(into.length + 1)}`;

const resource = (kind: string, name: string, spec: object) => ({
  apiVersion: RESOURCE_API,
  kind,
  metadata: { name },
  spec,
});

/** Where each skill is, as the resource file names it. */
type SkillRefs = ReadonlyMap<string, string>;

/** An Agent read from its own file where it is: only its skill folders. */
const fromResource = (
  agent: FoundAgent,
  from: { path: string; format: AgentFormat },
  skills: SkillRefs,
) =>
  resource("Agent", agent.name, {
    from,
    ...(agent.skills.length
      ? { skills: agent.skills.map((name) => skills.get(name)!) }
      : {}),
    // Named as their connection names them, which the file can't say.
    ...(agent.renamedTools && agent.tools ? { tools: agent.tools } : {}),
  });

/** An Agent resource with only the fields it has. */
const agentResource = (
  agent: FoundAgent,
  instructions: string,
  skills: SkillRefs,
) =>
  resource("Agent", agent.name, {
    ...(agent.description ? { description: agent.description } : {}),
    instructions,
    ...(agent.skills.length
      ? { skills: agent.skills.map((name) => skills.get(name)!) }
      : {}),
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.effort ? { effort: agent.effort } : {}),
    ...(agent.maxTurns !== null ? { maxTurns: agent.maxTurns } : {}),
    ...(agent.tools ? { tools: agent.tools } : {}),
    ...(agent.disallowedTools
      ? { disallowedTools: agent.disallowedTools }
      : {}),
  });

export type Merged = { agent: FoundAgent; copies: FoundAgent[] }[];

export type Write = (
  path: string,
  content: string | Buffer,
  why: string,
) => void;

/** Each agent's instructions and the resources file, with its Team. */
export function writeAgents(
  merged: Merged,
  options: ImportOptions & { skills: SkillRefs },
  write: Write,
  plan: ImportPlan,
) {
  const { into, skills } = options;
  const resources: unknown[] = [];
  for (const { agent, copies } of merged) {
    const only = copies.length === 1 ? copies[0]! : null;
    if (only && inPlace(only.real, options)) {
      resources.push(
        fromResource(
          agent,
          {
            path: fromIntoFolder(into, only.real!),
            format: FORMATS[only.host],
          },
          skills,
        ),
      );
      plan.agents.push({ name: agent.name, from: [only.from] });
      plan.notes.push(
        `Agent ${agent.name} is read from ${only.real} each time you plan: edit it there.`,
      );
    } else {
      const instructions = `${into}/${agent.name}.md`;
      write(instructions, agent.body, `instructions of ${agent.name}`);
      resources.push(
        agentResource(agent, fromInto(into, instructions), skills),
      );
      plan.agents.push({
        name: agent.name,
        from: copies.map((copy) => copy.from),
      });
    }
    for (const copy of copies)
      if (copy.place !== null)
        plan.rewrites.push(
          `${copy.place}: apply rewrites it from nodrail.yaml, with a header naming its source${agent.description ? "" : " and a description"}; ${copy.host === "claude-code" ? "its fields and instructions stay the same" : "the fields Nodrail carries stay the same"}. nodrail destroy puts your ${copy.real !== null && copy.real !== copy.place ? "link" : "file"} back.`,
        );
  }
  // With --watch and no agents, a Team of the person's own sessions: apply
  // still needs one to install the hook and its setup guard.
  if (merged.length > 0 || options.watch)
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
export function manifestText(
  hosts: Runtime[],
  into: string,
  connections: object,
  watch = false,
) {
  const manifest = {
    kind: "nodrail.project/v1",
    ...(hosts.length === 1
      ? { runtime: hosts[0] }
      : hosts.length > 1
        ? { runtimes: hosts }
        : {}),
    resources: `./${into}/agents.yaml`,
    ...(Object.keys(connections).length ? { connections } : {}),
    ...(watch ? { connect: { decide: "local", enforce: "watch" } } : {}),
  };
  const header = watch
    ? "# Written by nodrail import --watch: audit mode, no server. The hook records\n# what the policy would deny and blocks nothing; nodrail runs audit lists it.\n# Add a policy with nodrail add, then run nodrail plan.\n"
    : "# Written by nodrail import. Add a policy with nodrail add, then run nodrail plan.\n";
  return `${header}${stringify(manifest, { lineWidth: 0 })}`;
}
