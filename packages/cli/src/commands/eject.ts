import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parseAllDocuments } from "yaml";
import type { SetupAgent } from "@nodrail/sdk/yaml";
import type { Command } from "../context.ts";
import { CliError, UsageError } from "../io.ts";
import { MANIFEST_FILE } from "../project/lockfile.ts";
import { planProject, readProject } from "../project/project.ts";
import { writeProject } from "../project/store.ts";

export function checkEjectArgs(args: string[], values: Command["values"]) {
  if (values.all ? args.length !== 0 : args.length !== 1)
    throw new UsageError("Usage: nodrail eject <agent> | --all");
}

/** The fields an ejected Agent says itself, only those it has. */
function ejectedFields(agent: SetupAgent) {
  return {
    ...(agent.description !== null ? { description: agent.description } : {}),
    ...(agent.model !== null ? { model: agent.model } : {}),
    ...(agent.effort !== null ? { effort: agent.effort } : {}),
    ...(agent.maxTurns !== null ? { maxTurns: agent.maxTurns } : {}),
    ...(agent.tools !== null ? { tools: agent.tools } : {}),
    ...(agent.disallowedTools !== null
      ? { disallowedTools: agent.disallowedTools }
      : {}),
  };
}

/** The Agents to eject: the one named, or with --all every one read from a file. */
function chosenAgents(agents: SetupAgent[], command: Command) {
  const { values, args } = command;
  const sourced = agents.filter((agent) => agent.source !== null);
  if (values.all) return sourced;
  const chosen = sourced.filter((agent) => agent.name === args[0]);
  if (chosen.length === 0)
    throw new CliError(
      agents.some((agent) => agent.name === args[0])
        ? `Agent ${args[0]} isn't read from a file: nothing to eject.`
        : `No Agent named ${args[0]}.`,
    );
  return chosen;
}

/**
 * The instructions file an ejected Agent gets, beside its resource file,
 * with the text it was read with; null when it names its own already.
 */
function instructionsFor(root: string, agent: SetupAgent, force: boolean) {
  if (agent.instructions) return null;
  const path = posix.join(posix.dirname(agent.file), `${agent.name}.md`);
  const body = agent.source!.body;
  const there = existsSync(join(root, path))
    ? readFileSync(join(root, path), "utf8")
    : null;
  if (there !== null && there !== body && !force)
    throw new CliError(
      `${path} is already there with other text. Move it, or run again with --force to write over it.`,
    );
  return { path, body };
}

/**
 * `nodrail eject`: an Agent read `from` a host file becomes one written out
 * in full, its instructions in a file of its own beside the resource file,
 * and `from` taken away. What apply writes stays the same; the source file
 * is no longer read, so it stays as it is.
 */
export async function eject(command: Command) {
  const { io, values, args } = command;
  checkEjectArgs(args, values);
  const root = io.cwd;
  const done: string[] = [];
  writeProject({ root, home: io.home }, () => {
    const project = readProject(root);
    if (project.manifest === null)
      throw new CliError(`No ${MANIFEST_FILE} here.`);
    const { setup } = planProject({
      root,
      manifest: project.manifest,
      previous: project.lock,
    }).resolution;
    const writes = new Map<string, string>();
    for (const agent of chosenAgents(setup.agents, command)) {
      const instructions = instructionsFor(root, agent, values.force === true);
      if (instructions) writes.set(instructions.path, instructions.body);
      const text =
        writes.get(agent.file) ?? readFileSync(join(root, agent.file), "utf8");
      writes.set(
        agent.file,
        withoutFrom(
          text,
          agent,
          instructions && `./${posix.basename(instructions.path)}`,
        ),
      );
      done.push(
        `${agent.name}: written out in ${agent.file}${instructions ? `, instructions in ${instructions.path}` : ""}; ${agent.source!.path} is no longer read`,
      );
    }
    for (const [path, text] of writes) writeFileSync(join(root, path), text);
    return null;
  });
  command.say(
    done.length
      ? [
          ...done,
          "Next: run nodrail policy lock to review the change, then nodrail plan.",
        ].join("\n")
      : "No Agent is read from a file: nothing to eject.",
  );
}

/** The resource file with the Agent's `from` replaced by its fields. */
function withoutFrom(
  text: string,
  agent: SetupAgent,
  instructions: string | null,
) {
  const documents = parseAllDocuments(text);
  for (const document of documents) {
    if (
      document.get("kind") !== "Agent" ||
      document.getIn(["metadata", "name"]) !== agent.name
    )
      continue;
    document.deleteIn(["spec", "from"]);
    for (const [key, value] of Object.entries(ejectedFields(agent)))
      document.setIn(["spec", key], value);
    if (instructions !== null)
      document.setIn(["spec", "instructions"], instructions);
  }
  return documents
    .map((document) => document.toString({ lineWidth: 0 }))
    .join("");
}
