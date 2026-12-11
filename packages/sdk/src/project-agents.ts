import {
  isNotAgent,
  readAgentSource,
  type SourceAgent,
} from "./agent-formats.ts";
import type { AgentSource, Resource } from "./project-resources.ts";
import type { SetupContext } from "./project-setup.ts";
import {
  inProject,
  isWrittenPlace as written,
  LEAVES,
  realOrLoop,
  WRITTEN,
} from "./project-setup-paths.ts";

type AgentSpec = Extract<Resource, { kind: "Agent" }>["spec"];

/** A field an Agent can set itself or take from its `from` file. */
const CANONICAL = [
  "description",
  "model",
  "tools",
  "disallowedTools",
  "effort",
  "maxTurns",
] as const;

const shown = (value: unknown) =>
  Array.isArray(value) ? value.join(", ") : String(value);

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * The host agent file an Agent is read `from`, resolved one way into the
 * canonical fields: in the project (links followed only inside it), never
 * where nodrail writes, read whole and bounded. Each field nodrail.yaml
 * sets wins, and where that replaces the file's value it is said.
 */
function readFrom(
  context: SetupContext,
  spec: AgentSpec,
  file: string,
): { source: AgentSource; read: SourceAgent } | null {
  const from = spec.from!;
  const ref = from.path;
  const path = realOrLoop(context, file, ref);
  if (path === "loop") {
    context.problem(ref, file, "The link leads round in a loop");
    return null;
  }
  if (path === undefined) {
    context.problem(ref, file, LEAVES);
    return null;
  }
  if (written(path)) {
    context.problem(
      ref,
      file,
      "nodrail apply writes there, so an Agent can't be read from it; point from at the file you edit",
    );
    return null;
  }
  const text = context.host.read(path);
  if (text === undefined) {
    context.problem(ref, file, "No such file");
    return null;
  }
  const read = readAgentSource(from.format, text, path);
  if (typeof read === "string") {
    context.problem(ref, file, read);
    return null;
  }
  if (isNotAgent(read)) {
    context.problem(
      ref,
      file,
      `${read.notAgent}, so it isn't a ${from.format} agent file`,
    );
    return null;
  }
  if (!context.inputs.some((input) => input.path === path))
    context.inputs.push({ kind: "local", path, text });
  const overrides: string[] = [];
  for (const key of CANONICAL) {
    const mine = spec[key];
    const theirs = read[key];
    if (mine !== undefined && theirs !== null && !same(mine, theirs))
      overrides.push(
        `${key}: nodrail.yaml's ${shown(mine)} replaces ${path}'s ${shown(theirs)}`,
      );
  }
  if (spec.instructions !== undefined && read.body.trim() !== "")
    overrides.push(
      `instructions: ${spec.instructions} replaces the instructions in ${path}`,
    );
  return {
    read,
    source: {
      path,
      format: from.format,
      body: read.body,
      unknown: read.unknown,
      issues: read.issues,
      overrides,
    },
  };
}

/** Each skill the `from` file preloads, by name, among the Agent's folders. */
function sourceSkills(
  context: SetupContext,
  read: SourceAgent,
  at: { skills: string[]; ref: string; file: string },
) {
  const names = new Set(at.skills.map((folder) => folder.split("/").pop()!));
  for (const name of read.skills)
    if (!names.has(name))
      context.problem(
        at.ref,
        at.file,
        `It preloads skill ${name}: list that skill's folder under skills`,
      );
}

/** The Agent's own instructions file, as a project path, or null. */
function instructionsFile(
  context: SetupContext,
  spec: AgentSpec,
  file: string,
) {
  if (spec.instructions === undefined) return null;
  const path = inProject(context, file, spec.instructions);
  if (path === undefined) context.problem(spec.instructions, file, LEAVES);
  else if (written(path)) context.problem(spec.instructions, file, WRITTEN);
  else if (context.host.read(path) === undefined)
    context.problem(spec.instructions, file, "No such file");
  else return path;
  return null;
}

/** The Agent's skill folders, as project paths, each holding a SKILL.md. */
function skillFolders(context: SetupContext, spec: AgentSpec, file: string) {
  const skills: string[] = [];
  for (const ref of spec.skills) {
    const folder = inProject(context, file, ref.replace(/\/+$/, ""));
    // The SKILL.md itself may be a link: follow it too, so it can't lead out.
    const skill =
      folder === undefined
        ? undefined
        : context.host.real(`${folder}/SKILL.md`);
    if (folder === undefined || skill === undefined)
      context.problem(ref, file, LEAVES);
    else if (written(folder)) context.problem(ref, file, WRITTEN);
    else if (context.host.read(skill) === undefined)
      context.problem(ref, file, "No SKILL.md in that folder");
    else skills.push(folder);
  }
  return skills;
}

/** A canonical field: nodrail.yaml's, else the `from` file's, else none. */
const pick = <T>(mine: T | undefined, theirs: T | null | undefined) =>
  mine ?? theirs ?? null;

export function declareAgent(
  context: SetupContext,
  item: Extract<Resource, { kind: "Agent" }>,
  file: string,
) {
  const { spec } = item;
  const from = spec.from === undefined ? null : readFrom(context, spec, file);
  const instructions = instructionsFile(context, spec, file);
  const skills = skillFolders(context, spec, file);
  if (from)
    sourceSkills(context, from.read, { skills, ref: spec.from!.path, file });
  const read = from?.read;
  context.setup.agents.push({
    name: item.metadata.name,
    file,
    source: from?.source ?? null,
    description: pick(spec.description, read?.description),
    instructions,
    skills,
    model: pick(spec.model, read?.model),
    tools: pick(spec.tools, read?.tools),
    disallowedTools: pick(spec.disallowedTools, read?.disallowedTools),
    effort: pick(spec.effort, read?.effort),
    maxTurns: pick(spec.maxTurns, read?.maxTurns),
  });
}
