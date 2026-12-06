import { limitCount, runLimitsOf, type PolicyDocument } from "@nodrail/sdk";
import type { ProjectSetup } from "@nodrail/sdk/yaml";
import { effectiveDocument } from "./accountable.ts";
import { codexLosses } from "./codex.ts";
import { copilotLosses } from "./copilot.ts";
import { HOST_NAMES, type Runtime } from "./state.ts";

/**
 * What the team's agents ask that this host can't set, each said, never
 * dropped quietly: the host offers them its defaults there instead. And
 * the run limits it can't count: dispatches, on a host other than Claude
 * Code.
 */
export function hostLosses(
  runtime: Runtime,
  setup: ProjectSetup,
  effective = "",
) {
  const members = setup.agents.filter((agent) =>
    setup.team!.members.includes(agent.name),
  );
  const limits = uncountedDispatches(effectiveDocument(effective), runtime);
  if (runtime === "codex") return [...codexLosses(members), ...limits];
  if (runtime === "copilot") return [...copilotLosses(members), ...limits];
  return limits;
}

/**
 * Dispatches are counted only on Claude Code, whose synchronous Agent calls
 * end in an outcome the hook sees. On another host a limit that counts
 * them only warns, whatever its mode, so the same policy keeps denying on
 * Claude Code.
 */
export function uncountedDispatches(
  document: PolicyDocument | null,
  host: Runtime,
) {
  if (!document || host === "claude-code") return [];
  return runLimitsOf(document)
    .filter(
      (limit) => limit.mode !== "warn" && limitCount(limit) === "dispatches",
    )
    .map(
      ({ id }) =>
        `Run limit ${id} counts dispatches, and ${HOST_NAMES[host]} doesn't report when a dispatch ends: here it only warns at each dispatch and counts none. Claude Code enforces it.`,
    );
}
