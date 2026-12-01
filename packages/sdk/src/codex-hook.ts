// How Codex's subagent events read as the steps of a run.
import { objectOf } from "./copilot-hook.ts";
import type { Step } from "./run-steps.ts";
import type { RunEvent } from "./runs.ts";

const STEP_EVENTS = new Set(["SubagentStart", "SubagentStop"]);

/**
 * Set on a stop whose host stops an agent at the end of each turn: a stop
 * after the agent's step finished finishes a new step (run-hook.ts).
 */
export const TURN_STEPS = "nodrail_turn_steps";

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
 * with the same id and no new start: its stop is marked so the run hook
 * finishes a new step for that turn, and the latest turn decides.
 * `wait_agent`'s result also carries a child's final message, but keyed by
 * whatever target the model named and without the type, so it never
 * finishes a step.
 */
export function codexStepEvent(stdin: string): string | null {
  const said = objectOf(stdin);
  const name = said?.hook_event_name;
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
          ...(stop
            ? { last_assistant_message: message, [TURN_STEPS]: true }
            : {}),
        }
      : {}),
  });
}

/**
 * The step a later turn of an agent finishes, when the host stops an agent
 * at the end of each turn (Codex, marked with TURN_STEPS) and this agent's step
 * already finished: a new one, `<id>#<n>`, so the latest turn decides, as a
 * resumed subagent does on Claude Code. Null otherwise.
 */
export function laterTurn(
  event: Record<string, unknown>,
  step: Step,
  events: RunEvent[],
): Step | null {
  if (event.hook_event_name !== "SubagentStop" || event[TURN_STEPS] !== true)
    return null;
  const base = step.id.slice(0, 190);
  const turns = events.filter(
    (each) =>
      each.type === "step.finished" &&
      (each.step === step.id || each.step.startsWith(`${base}#`)),
  ).length;
  return turns === 0 ? null : { ...step, id: `${base}#${turns + 1}` };
}
