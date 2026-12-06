// Host adapter: which events start a subagent dispatch, end one, or end the
// turn that made it, on each host. The engine counts what this says
// (hook-run-limit.ts, and the control plane); nothing here decides policy.
import { describeToolCall, nonEmptyText, type ToolInput } from "./actions.ts";

/** Every host's tool that starts a subagent: Claude Code's, Copilot's and Codex's. */
const DISPATCH_TOOLS = new Set([
  "Agent",
  "Task",
  "spawn_agent",
  "collaborationspawn_agent",
]);

/** Claude Code's, whose synchronous calls end in their own outcome. */
const SYNCHRONOUS = new Set(["Agent", "Task"]);

type Event = Record<string, unknown>;

/** Whether a tool call starts a subagent, on any host. */
export const isDispatchCall = (event: Event) =>
  DISPATCH_TOOLS.has(nonEmptyText(event.tool_name) ?? "");

/** A dispatch a hook can count: its tool call, its parent session, the agent it starts and its prompt. */
export type DispatchStart = {
  call: string;
  session: string;
  agent: string;
  prompt: string | null;
};

/**
 * The dispatch a PreToolUse starts, null when it starts none, or why it
 * can't be counted: only a synchronous Claude Code Agent call ends in an
 * outcome the hook sees. Codex's `spawn_agent` returns at once and its
 * child is waited on with `wait_agent`, if ever, so its end is unknown.
 */
export function dispatchStart(
  event: Event,
  host: string | undefined,
): DispatchStart | { unsupported: string } | null {
  if (event.hook_event_name !== "PreToolUse" || !isDispatchCall(event))
    return null;
  const tool = nonEmptyText(event.tool_name)!;
  if ((host && host !== "claude-code") || !SYNCHRONOUS.has(tool))
    return {
      unsupported: `${host ?? "this host"} doesn't report when a dispatch ends; use Claude Code`,
    };
  return synchronousAgent(event, tool);
}

/** A synchronous Agent call's target, parent session and tool call, or why it has none. */
function synchronousAgent(
  event: Event,
  tool: string,
): DispatchStart | { unsupported: string } {
  const input = event.tool_input;
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return { unsupported: "the Agent call input is unavailable" };
  const args = input as ToolInput;
  if (args.run_in_background === true)
    return {
      unsupported:
        "background Agent calls have no synchronous completion boundary",
    };
  const action = describeToolCall(tool, args, nonEmptyText(event.cwd));
  if (action?.operation !== "agent" || action.resource.kind !== "agent")
    return { unsupported: "the target Agent could not be identified" };
  const session = nonEmptyText(event.session_id);
  const call = nonEmptyText(event.tool_use_id);
  if (!session || !call)
    return { unsupported: "it has no stable parent session and tool call id" };
  return {
    call,
    session,
    agent: action.resource.id,
    prompt: typeof args.prompt === "string" ? args.prompt : null,
  };
}

/** The dispatch an outcome ends: its tool call and parent session. */
export function dispatchEnd(event: Event) {
  const name = event.hook_event_name;
  if (name !== "PostToolUse" && name !== "PostToolUseFailure") return null;
  if (!SYNCHRONOUS.has(nonEmptyText(event.tool_name) ?? "")) return null;
  const call = nonEmptyText(event.tool_use_id);
  const session = nonEmptyText(event.session_id);
  return call && session ? { call, session } : null;
}

/**
 * The session whose turn this event ends, so what it dispatched and never
 * saw end never ran (refused at the permission prompt, denied by another
 * hook, interrupted): a parent turn's Stop (a Stop that carries `agent_id`
 * is a subagent's), its SessionEnd, or a resumed session, whose earlier
 * process is gone.
 */
export function turnEnd(event: Event) {
  const name = event.hook_event_name;
  const ends =
    (name === "Stop" && event.agent_id === undefined) ||
    name === "SessionEnd" ||
    (name === "SessionStart" && event.source === "resume");
  return ends ? nonEmptyText(event.session_id) : null;
}
