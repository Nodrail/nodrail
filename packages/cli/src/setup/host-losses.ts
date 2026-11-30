import type { ProjectSetup } from "@nodrail/sdk/yaml";
import { codexLosses } from "./codex.ts";
import { copilotLosses } from "./copilot.ts";
import type { Runtime } from "./state.ts";

/**
 * What the team's agents ask that this host can't set, each said, never
 * dropped quietly: the host offers them its defaults there instead.
 */
export function hostLosses(runtime: Runtime, setup: ProjectSetup) {
  const members = setup.agents.filter((agent) =>
    setup.team!.members.includes(agent.name),
  );
  if (runtime === "codex") return codexLosses(members);
  if (runtime === "copilot") return copilotLosses(members);
  return [];
}
