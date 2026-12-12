// What a session's own events are answered with, never a decision: its
// heartbeats (connected), and a session start told of a telemetry budget
// already used up.
import type { accessChecks } from "./hook-access.ts";
import { allowQuietly, type HookResult } from "./actions.ts";
import type { HookRun } from "./hook-command.ts";
import type { HookConnection } from "./hook-connection.ts";
import type { HookPolicy } from "./hook-policy.ts";
import { runLimitGate, type RunLimitPlace } from "./hook-run-limit.ts";
import { isSessionHeartbeat, type HostEvent } from "./hook-host-event.ts";
import {
  startNotice,
  telemetryRefusal,
  type StandingTarget,
} from "./hook-budget-standing.ts";
import { parseEvent } from "./local-hook.ts";
import type { Environment } from "./run-key.ts";
import { telemetryBudgetsOf } from "./policies.ts";

/**
 * SessionStart, a prompt, a notice, a stop or SessionEnd: a heartbeat for
 * the session, never a decision.
 */
export function sessionEvent({ stdin, copilot, step }: HostEvent) {
  // A Codex child's prompt is its turn starting: a step, not a heartbeat.
  if (copilot || !isSessionHeartbeat(step ?? stdin)) return null;
  return {
    stdin,
    start: parseEvent(stdin)?.hook_event_name === "SessionStart",
  };
}

/**
 * Tells the control plane the session is there (or has ended); without
 * one, keeps (or gives back) its local lease on its issue. A session can't
 * be refused, so a full run limit is said to the agent at the start
 * instead: its first call is denied with the same reason until a run ends,
 * or, for a limit that only warns, goes ahead with the same warning.
 * Otherwise a start is told a telemetry budget already used up.
 */
export async function sessionHeartbeat(
  session: { stdin: string; start: boolean },
  access: ReturnType<typeof accessChecks>,
  standing: () => Promise<HookResult | null>,
  limited: RunLimitPlace | null = null,
): Promise<HookResult> {
  const { accessRefusal, accessWarning } = await access(session.stdin);
  const local = limited ? runLimitGate(session.stdin, limited) : {};
  if (!session.start) return allowQuietly;
  // Watched, a full limit denies none of its calls, so none is announced.
  const full = limited?.watch ? undefined : local.refusal;
  const said = accessRefusal ?? full ?? accessWarning ?? local.warning;
  if (!said) return (await standing()) ?? allowQuietly;
  return {
    stdout: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: said,
      },
    }),
    stderr: "",
    exitCode: 0,
  };
}

/**
 * Where telemetry budgets are asked about: a project connected to decide in
 * the control plane. Watched, nothing is denied, so nothing is asked.
 */
export const standingTarget = (
  settings: HookConnection | null,
  evidence: HookPolicy["evidence"] | undefined,
  watch: boolean,
): StandingTarget | null | undefined =>
  watch
    ? undefined
    : settings?.decide === "cloud" && evidence
      ? evidence
      : null;

/**
 * SessionStart, with telemetry budgets: never refused, but a budget already
 * used up is said to the agent. Null for any other event, or without them.
 */
export async function sessionStanding(
  stdin: string,
  run: HookRun,
  context: { standing: StandingTarget | null | undefined; env: Environment },
): Promise<HookResult | null> {
  if (!telemetryBudgetsOf(run.document).length) return null;
  if (parseEvent(stdin)?.hook_event_name !== "SessionStart") return null;
  // Watched, nothing is asked; a session start is never refused anyway.
  if (context.standing === undefined) return allowQuietly;
  const notice = startNotice(
    stdin,
    await telemetryRefusal(stdin, run, {
      target: context.standing,
      env: context.env,
    }),
  );
  return notice ? { ...allowQuietly, stdout: notice } : allowQuietly;
}
