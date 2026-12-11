import { readdirSync } from "node:fs";
import { join } from "node:path";
import { agentName } from "@nodrail/sdk/hook-runs";
import type { ProjectSetup } from "@nodrail/sdk/yaml";

/**
 * The agents a session can start, by the name runs and gates give them:
 * each declared Agent, and each agent a declared plugin brings, which
 * Claude Code names `<plugin>:<agent>`. Runs and gates spell names
 * lowercase with anything but letters, digits, `_` and `-` made a `-`, so
 * `team:qa` and `team-qa` are one agent to them.
 */
function startable(root: string, setup: ProjectSetup) {
  const named: { label: string; name: string }[] = setup.agents.map(
    (agent) => ({ label: `Agent ${agent.name}`, name: agent.name }),
  );
  for (const plugin of setup.plugins) {
    let files: string[];
    try {
      files = readdirSync(join(root, plugin.folder, "agents"));
    } catch {
      continue;
    }
    for (const file of files.filter((each) => each.endsWith(".md")).sort()) {
      const host = `${plugin.name}:${file.slice(0, -3)}`;
      named.push({
        label: `plugin ${plugin.name}'s agent ${host}`,
        name: agentName(host),
      });
    }
  }
  return named;
}

/** A note for each name two startable agents share. */
export function nameCollisionNotes(root: string, setup: ProjectSetup) {
  const byName = new Map<string, string[]>();
  for (const { label, name } of startable(root, setup))
    byName.set(name, [...(byName.get(name) ?? []), label]);
  return [...byName]
    .filter(([, labels]) => labels.length > 1)
    .map(
      ([name, labels]) =>
        `${labels.join(" and ")} are both ${name} to runs and gates: a gate waiting for one is met by the other. Rename one.`,
    );
}
