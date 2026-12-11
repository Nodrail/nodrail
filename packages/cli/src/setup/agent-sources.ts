import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentFormat, ProjectSetup, SetupAgent } from "@nodrail/sdk/yaml";
import { sha256 } from "../project/lockfile.ts";
import { agentPlace } from "../import/discover.ts";
import type { Step } from "./plan.ts";
import type { Runtime, SetupState } from "./state.ts";

/** An Agent read `from` a host file, as plan shows it: resolved and pinned. */
export type SourcePlan = {
  agent: string;
  path: string;
  format: AgentFormat;
  /** The file's bytes as plan read them; the lock records the same. */
  sha256: string;
  /** The canonical Agent the engine, policy and console see. */
  resolved: {
    description: string | null;
    instructions: string;
    skills: string[];
    model: string | null;
    tools: string[] | null;
    disallowedTools: string[] | null;
    effort: string | null;
    maxTurns: number | null;
  };
};

const resolvedOf = (agent: SetupAgent): SourcePlan["resolved"] => ({
  description: agent.description,
  instructions: agent.instructions ?? `from ${agent.source!.path}`,
  skills: agent.skills,
  model: agent.model,
  tools: agent.tools,
  disallowedTools: agent.disallowedTools,
  effort: agent.effort,
  maxTurns: agent.maxTurns,
});

/** Every file nodrail apply wrote, on any host. */
const managedFiles = (state: SetupState | null) =>
  new Set(
    Object.values(state?.hosts ?? {}).flatMap((host) =>
      Object.keys(host?.files ?? {}),
    ),
  );

/**
 * The Agents read from host files: each resolved with the digest of what
 * was read, what nodrail.yaml overrides, and what the file says that an
 * Agent has no place for: a note, or with `strict` a problem. A file
 * nodrail apply wrote can't be a source: the flow is one way.
 */
export function agentSources(
  root: string,
  setup: ProjectSetup,
  state: SetupState | null,
  strict: boolean,
) {
  const sources: SourcePlan[] = [];
  const problems: string[] = [];
  const notes: string[] = [];
  const managed = managedFiles(state);
  for (const agent of setup.agents) {
    const source = agent.source;
    if (!source) continue;
    if (managed.has(source.path))
      problems.push(
        `${agent.name}: from ${source.path} is a file nodrail apply wrote; point from at the file you edit`,
      );
    sources.push({
      agent: agent.name,
      path: source.path,
      format: source.format,
      sha256: sha256(readFileSync(join(root, source.path))),
      resolved: resolvedOf(agent),
    });
    const said = [
      ...source.unknown.map(
        (key) =>
          `${agent.name}: ${source.path} has ${key}, which an Agent has no place for, so it isn't carried`,
      ),
      ...source.issues.map((issue) => `${agent.name}: ${issue}`),
    ];
    if (strict) problems.push(...said.map((line) => `--strict: ${line}`));
    else notes.push(...said);
    notes.push(...source.overrides.map((line) => `${agent.name}: ${line}`));
  }
  return { sources, problems, notes };
}

/** The Agents read from files, for the plan a person reads. */
export function sourceLines(sources: readonly SourcePlan[]) {
  if (sources.length === 0) return [];
  const list = (value: string[] | null) =>
    value === null ? "host default" : value.join(", ") || "none";
  return [
    "",
    "Agents read from files (edit the file; plan reads it each time)",
    ...sources.flatMap((each) => [
      `  ${each.agent} ← ${each.path} (${each.format}) sha256 ${each.sha256}`,
      `    description: ${each.resolved.description ?? "none"}`,
      `    instructions: ${each.resolved.instructions}`,
      `    model: ${each.resolved.model ?? "host default"}; effort: ${each.resolved.effort ?? "host default"}; maxTurns: ${each.resolved.maxTurns ?? "host default"}`,
      `    tools: ${list(each.resolved.tools)}; disallowedTools: ${list(each.resolved.disallowedTools)}`,
      `    skills: ${each.resolved.skills.join(", ") || "none"}`,
    ]),
  ];
}

/**
 * Each generated agent file read from a source says where to edit it: the
 * source, never the file apply writes over it, which the next apply
 * replaces again.
 */
export function sourceSteps(
  steps: Step[],
  sources: readonly SourcePlan[],
  runtime: Runtime,
) {
  for (const source of sources) {
    const place = agentPlace(runtime, source.agent);
    for (const step of steps)
      if (
        step.path === place &&
        step.path !== source.path &&
        step.action !== "keep" &&
        step.action !== "remove"
      )
        step.why = `${step.why}. Edit ${source.path}, not ${place}`;
  }
  return steps;
}
