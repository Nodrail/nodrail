import {
  guardsOf,
  limitsOf,
  countedLocally,
  limitCount,
  runLimitsOf,
  SESSION_HEARTBEAT_EVENTS,
  telemetryBudgetsOf,
} from "@nodrail/sdk";
import { launcherTail, launchShell } from "./launcher.ts";
import { claudeMarketplace, claudePluginSettings } from "./plugins.ts";
import { stringify } from "yaml";
import {
  compilePolicies,
  type ProjectSetup,
  type SetupAgent,
} from "@nodrail/sdk/yaml";
import { evidenceRead } from "./accountable.ts";
import { hookReads, mcpServerEntries } from "./connections.ts";
import { agentUsage, type AgentUsage } from "./agent-usage.ts";
import { connectRead } from "./connect.ts";
import type { Env } from "../config.ts";
import type { CompiledContracts } from "../contracts/engine.ts";
import {
  byPath,
  PROTECT_LIST,
  teamFiles,
  type DesiredFile,
} from "./team-files.ts";

export { EFFECTIVE_FILE, type DesiredFile } from "./team-files.ts";
export const SETTINGS_FILE = ".claude/settings.json";
/** The project's MCP servers, which Claude Code starts once switched on. */
export const MCP_FILE = ".mcp.json";
/** The first Claude Code whose hooks take `onFailure: "block"`. */
export const MIN_CLAUDE = "2.1.295";

/** What nodrail sets in Claude Code's settings, next to anything else there. */
export type DesiredSettings = {
  /** The agent a session starts as, or null to leave the person's own. */
  agent: string | null;
  hook: HookGroup;
  /** `.mcp.json` entries for the connections, by name. */
  mcpServers: Record<string, unknown>;
  /** The project's plugin marketplace, and the plugins it switches on. */
  plugins: {
    marketplaces: Record<string, unknown>;
    enabled: Record<string, boolean>;
  };
  /** The session-start hook that records an observation, unless turned off. */
  observe: HookGroup | null;
  /**
   * The same policy hook on SubagentStart and SubagentStop, which record a
   * run's steps: only when the policy has gates, budgets or receipt
   * contracts, which need them.
   */
  steps: HookGroup | null;
  /**
   * The same policy hook on PostToolUse and PostToolUseFailure, which settle
   * a call's numeric budget reservations or local dispatch leases.
   */
  settle: HookGroup | null;
  /**
   * The same policy hook on SessionStart, next to the observation: only
   * when the policy has telemetry budgets, so a session that starts with one
   * already used up is told so (a session start is never refused).
   */
  start: HookGroup | null;
  /**
   * The agent's own usage telemetry, when wanted: the user settings' and the
   * project's entries. The plan keeps it only once the person says yes.
   */
  telemetry: AgentUsage | null;
  /**
   * The same policy hook on SessionStart, UserPromptSubmit, Notification,
   * Stop and SessionEnd, for a project connected to a control plane, or
   * one whose policy limits runs per key or groups a project limit: the
   * session's heartbeats, which keep it among the active runs (idle when none
   * is a tool call for long), release dispatch claims, and give back its run
   * slot, path locks and key leases when it ends. Never a decision: none of
   * these events is ever refused.
   */
  session: HookGroup | null;
};
type HookGroup = {
  matcher?: string;
  hooks: {
    type: "command";
    command: string;
    onFailure?: "block";
  }[];
};

/** Hook events nodrail sets in Claude Code's settings, besides PreToolUse. */
export const STEP_EVENTS = ["SubagentStart", "SubagentStop"] as const;

/** Outcome events: the hook settles budgets on them (never judges a call). */
export const SETTLE_EVENTS = ["PostToolUse", "PostToolUseFailure"] as const;

/**
 * Session events: heartbeats for the control plane (connected projects
 * only). Those that aren't tool calls (a prompt, a notice, a stop) keep a
 * session that only talks active, so it can be seen idle.
 */
export const SESSION_EVENTS = SESSION_HEARTBEAT_EVENTS;

/**
 * Whether the effective policy records runs: every document past version 1.
 * Version 2 has gates or budgets; version 3 adds declared receipts, read
 * when a subagent stops. A later one needs them as much.
 */
export const usesRuns = (effective: string) => {
  const compiled = compilePolicies([
    { name: "effective.yaml", text: effective },
  ]);
  return compiled.ok && compiled.document.version !== 1;
};

/**
 * Whether the effective policy has numeric budgets (engine level 5): their
 * reservations settle on a call's outcome, so the hook must see it too.
 */
export const usesLimits = (effective: string) => {
  const compiled = compilePolicies([
    { name: "effective.yaml", text: effective },
  ]);
  // Telemetry budgets settle nothing: the control plane counts them.
  return compiled.ok && limitsOf(compiled.document).length > 0;
};

/**
 * Whether the hook must see each call's outcome: numeric budgets settle on
 * it, and a `failures` loop guard (engine level 6) counts the failed ones.
 * Without the outcome events a breaker would never trip.
 */
export const usesOutcomes = (effective: string) => {
  if (usesLimits(effective) || usesDispatchLimits(effective)) return true;
  const compiled = compilePolicies([
    { name: "effective.yaml", text: effective },
  ]);
  return (
    compiled.ok &&
    guardsOf(compiled.document).some((guard) => guard.kind === "failures")
  );
};

/**
 * Whether the effective policy has telemetry budgets (engine level 6): the
 * hook asks where they stand as a session starts, so it must see SessionStart.
 */
export const usesTelemetryBudgets = (effective: string) => {
  const compiled = compilePolicies([
    { name: "effective.yaml", text: effective },
  ]);
  return compiled.ok && telemetryBudgetsOf(compiled.document).length > 0;
};

/**
 * Whether the hook counts a run limit itself (countedLocally): it keeps a
 * lease per session, renewed and given back by the session's own events.
 */
export const usesSessionLeases = (effective: string) => {
  const compiled = compilePolicies([
    { name: "effective.yaml", text: effective },
  ]);
  return compiled.ok && runLimitsOf(compiled.document).some(countedLocally);
};

/**
 * Whether it counts dispatches or calls itself: each gives its lease back
 * at its outcome.
 */
export const usesDispatchLimits = (effective: string) => {
  const compiled = compilePolicies([
    { name: "effective.yaml", text: effective },
  ]);
  return (
    compiled.ok &&
    runLimitsOf(compiled.document).some(
      (limit) =>
        countedLocally(limit) &&
        (limitCount(limit) === "dispatches" || limitCount(limit) === "calls"),
    )
  );
};

/** How nodrail's own hook command starts, to find it among others. */
export const HOOK_PREFIX = `nodrail policy hook "$CLAUDE_PROJECT_DIR/.nodrail/`;

/** How the session-start observation's command starts, on both hosts. */
export const OBSERVE_PREFIX = "nodrail observe ";

/** Recognize pre-switch-over hooks so apply replaces them in place. */
export const CONNECT_PREFIX = `nodrail connect hook "$CLAUDE_PROJECT_DIR/.nodrail/`;

/** Whether a command is nodrail's policy hook, local or connected. */
export const isPolicyHook = (command: string) =>
  launcherTail(command).startsWith(HOOK_PREFIX.slice(8)) ||
  command.startsWith(CONNECT_PREFIX);

export const isObserveHook = (command: string) =>
  launcherTail(command).startsWith(OBSERVE_PREFIX.slice(8));

/** Whether a hook command is one of nodrail's own. */
export const isNodrailHook = (command: unknown) =>
  typeof command === "string" &&
  (isPolicyHook(command) || isObserveHook(command));

/** The observation command, for a project the host names by `root`. */
export const observeCommand = (
  root: string,
  setup: Pick<ProjectSetup, "observe">,
) =>
  `${launchShell} observe ${root} --detach${setup.observe.names ? " --names" : ""}`;

export type ClaudeSetup = {
  files: DesiredFile[];
  settings: DesiredSettings;
  problems: string[];
  /** Declared agents left out because they aren't on the team. */
  skipped: string[];
};

/**
 * What Claude Code needs to run the team: an agent file per member, the
 * skills they use, the effective policy, and settings that start the session
 * as the entry agent, when the team names one, with the policy hook in
 * front of every tool call. The
 * hook blocks when it can't run, so a missing `nodrail` stops calls rather
 * than letting them through.
 */
export function claudeCodeSetup(input: {
  root: string;
  setup: ProjectSetup;
  effective: string;
  inputs: string[];
  contracts?: CompiledContracts | null;
  /** Where the hook asks Cloud about evidence (NODRAIL_URL). */
  env?: Env;
}): ClaudeSetup {
  const { root } = input;
  const parts = teamFiles({
    ...input,
    skillsFolder: ".claude/skills",
  });
  const { team } = parts;
  const files = [...parts.files, ...claudeMarketplace(input.setup)];
  for (const agent of parts.members)
    files.push({
      path: `.claude/agents/${agent.name}.md`,
      content: Buffer.from(
        agentFile(
          agent,
          team.name,
          parts.skills.get(agent.name)!,
          parts.body(agent),
        ),
      ),
      why: `agent ${agent.name}`,
    });
  const connections = input.setup.connections;
  const cloud = input.setup.connect?.decide === "cloud";
  const path = (file: string) => `"$CLAUDE_PROJECT_DIR/${file}"`;
  const reads = hookReads(input.setup, path);
  const policy = input.setup.connect
    ? connectRead(input.setup, path)
    : evidenceRead(input, path);
  const command = `${launchShell} ${HOOK_PREFIX.slice(8)}effective.yaml" --protect-list ${path(PROTECT_LIST)}${reads}${policy}${team.entry !== null ? ` --agent ${team.entry}` : ""}`;
  // Claude Code starts a project server in the project folder; the runner
  // finds the file by its full path anyway.
  const mcpServers = mcpServerEntries(root, connections, { type: "stdio" });
  return {
    files: files.sort(byPath),
    settings: {
      agent: team.entry,
      mcpServers,
      plugins: claudePluginSettings(root, input.setup),
      ...policyHooks(command, cloud, input.effective),
      // Records what is set up at each session start; never blocks one.
      observe: input.setup.observe.sessionStart
        ? {
            hooks: [
              {
                type: "command",
                command: observeCommand(`"$CLAUDE_PROJECT_DIR"`, input.setup),
              },
            ],
          }
        : null,
      telemetry: agentUsage(input.setup),
    },
    problems: parts.problems,
    skipped: parts.skipped,
  };
}

/**
 * The policy hook on each event it needs: every call, and the steps and
 * outcomes when the policy keeps runs or numeric budgets, or for connected
 * reporting, and the session start when it has telemetry budgets.
 */
function policyHooks(
  command: string,
  cloud: boolean,
  effective: string,
): Pick<DesiredSettings, "hook" | "steps" | "settle" | "session" | "start"> {
  return {
    hook: {
      matcher: "*",
      hooks: [
        {
          type: "command",
          command,
          onFailure: "block",
        },
      ],
    },
    steps:
      cloud || usesRuns(effective)
        ? { hooks: [{ type: "command", command }] }
        : null,
    // An outcome is recorded, never judged: a failure here mustn't block.
    settle:
      cloud || usesOutcomes(effective)
        ? { matcher: "*", hooks: [{ type: "command", command }] }
        : null,
    session:
      cloud || usesSessionLeases(effective)
        ? { hooks: [{ type: "command", command }] }
        : null,
    // Told, never refused: a session start doesn't block on it either.
    start: usesTelemetryBudgets(effective)
      ? { hooks: [{ type: "command", command }] }
      : null,
  };
}

function agentFile(
  agent: SetupAgent,
  team: string,
  skills: string[],
  body: string,
) {
  const front: Record<string, unknown> = {
    name: agent.name,
    description:
      agent.description ?? `The ${agent.name} agent of team ${team}.`,
  };
  if (agent.model) front.model = agent.model;
  // Claude Code reads both tool lists as comma-separated names.
  if (agent.tools) front.tools = agent.tools.join(", ");
  if (agent.disallowedTools)
    front.disallowedTools = agent.disallowedTools.join(", ");
  if (agent.effort) front.effort = agent.effort;
  if (agent.maxTurns !== null) front.maxTurns = agent.maxTurns;
  // Preloads each skill whole, so the agent has its procedure from the start.
  if (skills.length > 0) front.skills = skills;
  return `---
# Written by nodrail apply from ${agent.file}. Change that file, not this one.
${stringify(front, { lineWidth: 0 })}---
${body}`;
}
