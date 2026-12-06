// How Codex's subagent events read as the steps of a run.
import { objectOf } from "./copilot-hook.ts";
import { TURN } from "./codex-turns.ts";

const STEP_EVENTS = new Set(["SubagentStart", "SubagentStop"]);

const filled = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/**
 * A subagent starting or stopping under Codex, as the step event the run
 * hook records, or null for any other event. Codex (verified against the
 * source of 0.172.0) runs `SubagentStart` when a child that `spawn_agent`
 * started begins, and `SubagentStop` when each of its turns ends, with the
 * child's thread id in `agent_id` (the same on both), the type it was
 * spawned as in `agent_type` (`default` without one), the root session's
 * id in `session_id`, and on a stop the turn's final text in
 * `last_assistant_message` (null when there was none). The root's own turn
 * ends with `Stop`, a heartbeat, never a step.
 *
 * Only those fields are passed on: the step's agent is the type Codex
 * says, never a name from anywhere else. An event that doesn't read that
 * way stays a step, so it is never judged or refused, but loses its
 * `agent_id`: no step is recorded, and a gate waiting for one stays shut.
 * A child given another turn (`send_input`, `followup_task`) stops again
 * with the same id and no new start. So a stop is marked as a turn's end,
 * and the child's own `UserPromptSubmit` (which carries its `agent_id` and
 * `agent_type`; the root's carries none and stays a heartbeat) becomes a
 * turn's start: the run hook makes each later turn a step (codex-turns.ts).
 * `wait_agent`'s result also carries a child's final message, but keyed by
 * whatever target the model named and without the type, so it never
 * finishes a step.
 */
export function codexStepEvent(stdin: string): string | null {
  const said = objectOf(stdin);
  const name = said?.hook_event_name;
  if (said && name === "UserPromptSubmit") return turnStart(said);
  if (!said || typeof name !== "string" || !STEP_EVENTS.has(name)) return null;
  const stop = name === "SubagentStop";
  const message = said.last_assistant_message;
  const readable =
    filled(said.agent_id) &&
    filled(said.agent_type) &&
    (!stop || message === null || typeof message === "string");
  return JSON.stringify({
    hook_event_name: name,
    session_id: said.session_id,
    cwd: said.cwd,
    ...(readable
      ? {
          agent_id: said.agent_id,
          agent_type: said.agent_type,
          ...(stop ? { last_assistant_message: message, [TURN]: "stop" } : {}),
        }
      : {}),
  });
}

/** A child's turn starting, or null for the root's prompt or an unreadable one. */
function turnStart(said: Record<string, unknown>): string | null {
  if (!filled(said.agent_id) || !filled(said.agent_type)) return null;
  return JSON.stringify({
    hook_event_name: "SubagentStart",
    session_id: said.session_id,
    cwd: said.cwd,
    agent_id: said.agent_id,
    agent_type: said.agent_type,
    [TURN]: "start",
  });
}
