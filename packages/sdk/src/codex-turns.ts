// A Codex child's turns as the steps of a run. Codex runs `SubagentStart`
// once per child and `SubagentStop` at the end of each of its turns, so a
// child given more work (`send_input`, `followup_task`) stops again with
// the same id. Each later turn is a step of its own, `<id>#<n>`, so the
// latest turn decides, as a resumed subagent does on Claude Code; it starts
// where the turn is seen to start, and when it isn't, the turn's finish
// counts only if nothing happened since the child's last one.
import { isAgentEvent, type RunEvent } from "./runs.ts";
import type { Step } from "./run-steps.ts";
import { CODEX_NAMESPACE } from "./codex-namespace.ts";

/** Set by the Codex adapter: "start" on a child's turn starting, "stop" on its end. */
export const TURN = "nodrail_turn";

/**
 * The tools that start a child's turn, with Codex's namespace in front if
 * any (codex-actions.ts). `send_message` isn't one: it only queues a
 * message, and "does not trigger a new turn" (Codex 0.174.0,
 * core/src/tools/handlers/multi_agents_spec.rs).
 */
const RETASK = new RegExp(
  `^${CODEX_NAMESPACE}(send_input|followup_task|resume_agent)$`,
);

type Event = Record<string, unknown>;

/** A child's steps so far: its first step's, and its turns' after it. */
function turnState(events: RunEvent[], base: string) {
  const ids = new Set<string>();
  const finished = new Set<string>();
  let started = false;
  let latest: string | null = null;
  let lastFinish = -1;
  events.forEach((event, index) => {
    if (event.type !== "step.started" && event.type !== "step.finished") return;
    if (event.step !== base && !event.step.startsWith(`${base}#`)) return;
    ids.add(event.step);
    if (event.type === "step.started") {
      started ||= event.step === base;
      latest = event.step;
    } else {
      finished.add(event.step);
      lastFinish = index;
    }
  });
  const open = latest !== null && !finished.has(latest) ? latest : null;
  return { started, open, next: `${base}#${ids.size + 1}`, lastFinish };
}

/** Whether an event is the child's own: under its first step or a turn. */
const isChild = (event: RunEvent, base: string) =>
  isAgentEvent(event) &&
  typeof event.step === "string" &&
  (event.step === base || event.step.startsWith(`${base}#`));

/**
 * Whether nothing happened since the child last finished: no other agent
 * started, acted or finished, and no change was made, so a turn whose start
 * wasn't seen can't have missed any work.
 */
function quietSince(events: RunEvent[], from: number, agent: string) {
  return events
    .slice(from + 1)
    .every(
      (event) =>
        !isAgentEvent(event) ||
        (event.agent === agent &&
          !(event.type === "action" && event.change === true)),
    );
}

export type TurnPlan = {
  /** The step the event starts or finishes. */
  step: Step;
  /** Record its start first. */
  start: boolean;
  /** Record its finish (a stop). */
  finish: boolean;
};

/**
 * What a Codex child's turn event records, or null for any other event.
 * A turn starting (the child's `UserPromptSubmit`) opens the next step
 * once the child's first step began and its latest one finished. A stop
 * finishes the step that is open; else, its turn's start unseen, it
 * finishes a new one, started at the stop only if nothing happened since
 * the child's last finish, and otherwise with no start, so it meets no
 * gate. A child whose first step was never seen to start opens none.
 */
export function codexTurn(
  event: Event,
  step: Step,
  events: RunEvent[],
): TurnPlan | null {
  const marked = event[TURN];
  if (marked !== "start" && marked !== "stop") return null;
  // An id too long to number its turns keeps one step, as on other hosts:
  // its stops finish it, and a later turn's start records nothing.
  if (step.id.length > 190)
    return marked === "start" ? { step, start: false, finish: false } : null;
  const base = step.id;
  const state = turnState(events, base);
  const next = { ...step, id: state.next };
  if (marked === "start")
    return state.started && !state.open
      ? { step: next, start: true, finish: false }
      : { step, start: false, finish: false };
  if (!state.started) return { step, start: false, finish: true };
  if (state.open)
    return { step: { ...step, id: state.open }, start: false, finish: true };
  return {
    step: next,
    start: quietSince(events, state.lastFinish, step.agent),
    finish: true,
  };
}

/**
 * The turn a parent's call hands a child, when it names the child's thread
 * id (`target`, or `id` for `resume_agent`), that child's latest step
 * finished, and the child did nothing since: its next step, starting now.
 * Null otherwise, as when the call names the child by nickname, or when the
 * child acted after its last finish, so a turn whose start wasn't seen is
 * running: the input joins that turn, whose finish then starts nothing.
 */
export function handedTurn(event: Event, events: RunEvent[]): Step | null {
  const tool = event.tool_name;
  if (
    typeof tool !== "string" ||
    tool.startsWith("mcp__") ||
    !RETASK.test(tool)
  )
    return null;
  const input = event.tool_input as { target?: unknown; id?: unknown } | null;
  const target = input?.target ?? input?.id;
  if (typeof target !== "string" || !target) return null;
  const first = events.find(
    (each) => each.type === "step.started" && each.step === target,
  );
  if (!first || !isAgentEvent(first)) return null;
  if (target.length > 190) return null;
  const state = turnState(events, target);
  if (state.open) return null;
  if (events.slice(state.lastFinish + 1).some((each) => isChild(each, target)))
    return null;
  return { id: state.next, agent: first.agent };
}
