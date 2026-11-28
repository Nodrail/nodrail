import { accessChecks } from "./hook-access.ts";
import { allowQuietly, type HookResult } from "./actions.ts";
import type { HookIo, HookRun } from "./hook-command.ts";
import type { HookConnection } from "./hook-connection.ts";
import type { HookPolicy } from "./hook-policy.ts";
import {
  answer,
  decideForHost,
  type HostEvent,
  type PrepareTool,
} from "./hook-host-event.ts";
import { budgetExecution } from "./hook-budget-execution.ts";
import { coordinationFor, type Coordination } from "./hook-touches.ts";
import { hookEvidence } from "./hook-evidence.ts";
import { reporterOf, sessionOf, sinkOf } from "./hook-reporting.ts";
import { policyDigestWarning } from "./hook-policy-digest.ts";
import { told, type Observed } from "./hook-telemetry.ts";
import {
  decideToolCall,
  judgeToolCall,
  parseEvent,
  toolIntegrity,
  type LocalHookOptions,
} from "./local-hook.ts";
import type { Environment } from "./run-key.ts";
import type { Guards } from "./hook-setup.ts";
import { protectedPaths } from "./rules-guard.ts";
import { runHook } from "./run-hook.ts";
import { connectedStops, ledgerStop, stopRefusal } from "./run-stop.ts";

const identityOf = (values: HookRun["values"]) => ({
  agent: values.agent,
  installation: values.installation,
});

export function hookOptions(run: HookRun, guards: Guards) {
  const { values, document, now, paths } = run;
  return {
    document,
    now,
    protect: [...protectedPaths(paths), ...(guards.setup?.paths ?? [])],
    ...guards,
    host:
      values.host === "codex" ? ("codex" as const) : ("claude-code" as const),
    unmatched:
      values.unmatched === "allow" ? ("allow" as const) : ("deny" as const),
    ...identityOf(values),
  };
}

function warnPolicySkew(run: HookRun, io: HookIo) {
  if (run.values.report && run.policyDigest && run.paths[0]) {
    const warning = policyDigestWarning(run.paths[0], run.policyDigest);
    if (warning) io.writeError(warning);
  }
}

export async function evaluateHook(
  run: HookRun,
  io: HookIo,
  input: {
    env: Environment;
    event: HostEvent;
    guards: Guards;
    connected: HookPolicy | null;
    settings: HookConnection | null;
  },
) {
  const {
    env,
    event: { step, copilot },
    guards,
    connected,
  } = input;
  const { evidence, digest, watch = false } = connected ?? {};
  const sink = sinkOf(run, io, input.settings, evidence?.token);
  warnPolicySkew(run, io);
  sink?.inventory?.();
  const base = {
    ...hookOptions(run, guards),
    ...reporterOf(run, io, sink, sessionOf(input.event.stdin)),
    keyHost: copilot ? "copilot" : undefined,
  };
  const runs = run.document.version !== 1 || digest !== undefined || watch;
  const access = accessChecks(evidence, input.settings, run.values.agent, {
    host: copilot ? "copilot" : base.host,
    env,
  });
  const session = sessionEvent(input.event);
  if (session) return answer(io, await sessionHeartbeat(session, access));
  if (step) {
    const recorded = await recordHookStep(step, base, {
      env,
      runs,
      access,
      connected: !!evidence,
    });
    return answer(io, recorded);
  }
  const execution = budgetExecution(watch ? null : sink, {
    env,
    policyDigest: run.policyDigest ?? null,
    fetch: io.fetch,
  });
  const notices: Observed[] = [];
  const observe = copilot
    ? (item: Observed) => notices.push(item)
    : base.observe;
  const stops = connectedStops(evidence, input.settings);
  const prepare = prepareCalls({
    run,
    base: { ...base, observe, ...stops.options },
    env,
    connected,
    watch,
    access,
    execution,
    runs,
    coordinate: (stdin) =>
      coordinationFor(stdin, {
        document: run.document,
        target: input.settings?.decide === "cloud" ? evidence : null,
        env,
      }),
  });
  const finish = (result: HookResult, patch: boolean) =>
    reportPatch(execution.finish(result, patch), notices, base.observe);
  const decided = await decideForHost(
    input.event,
    guards.connections,
    prepare,
    finish,
  );
  await stops.tell((text) => io.writeError(text));
  return answer(io, decided);
}

/** SessionStart or SessionEnd: a heartbeat for the session, never a decision. */
function sessionEvent({ stdin, copilot }: HostEvent) {
  if (copilot) return null;
  const name = parseEvent(stdin)?.hook_event_name;
  return name === "SessionStart" || name === "SessionEnd"
    ? { stdin, name: name as "SessionStart" | "SessionEnd" }
    : null;
}

/**
 * Tells the control plane a session started or ended. A session can't be
 * refused, so a full run limit is said to the agent at the start instead:
 * its first call is denied with the same reason until a run ends.
 */
async function sessionHeartbeat(
  session: { stdin: string; name: "SessionStart" | "SessionEnd" },
  access: ReturnType<typeof accessChecks>,
): Promise<HookResult> {
  const { accessRefusal } = await access(session.stdin);
  if (session.name !== "SessionStart" || !accessRefusal) return allowQuietly;
  return {
    stdout: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: accessRefusal,
      },
    }),
    stderr: "",
    exitCode: 0,
  };
}

async function recordHookStep(
  step: string,
  base: LocalHookOptions,
  context: {
    env: Environment;
    runs: boolean;
    access: ReturnType<typeof accessChecks>;
    connected: boolean;
  },
) {
  if (!context.runs) return allowQuietly;
  const caller = await context.access(step);
  if (caller.accessRefusal || (context.connected && !caller.caller))
    return allowQuietly;
  return runHook(step, { ...base, ...caller }, context.env);
}

function reportPatch(
  result: HookResult,
  notices: Observed[],
  observe: LocalHookOptions["observe"],
) {
  for (const item of notices)
    observe?.(
      result.stdout && told(item.judged) === "allow"
        ? deniedPatch(item, result)
        : item,
    );
  return result;
}

function prepareCalls(input: {
  run: HookRun;
  base: LocalHookOptions;
  env: Environment;
  connected: HookPolicy | null;
  watch: boolean;
  access: ReturnType<typeof accessChecks>;
  execution: ReturnType<typeof budgetExecution>;
  runs: boolean;
  coordinate: (stdin: string) => Promise<Coordination>;
}): PrepareTool {
  const { run, base, env, connected, watch, access, execution, runs } = input;
  return async (event) => {
    const checked = await access(event);
    // Run limits and path locks: a refusal the rules can't lift, or a lock
    // another run holds, which denies only what the rules would allow.
    const coordination = checked.accessRefusal
      ? {}
      : await input.coordinate(event);
    const caller = coordination.refusal
      ? { ...checked, accessRefusal: coordination.refusal }
      : checked;
    const integrity = watch ? toolIntegrity(event, base) : null;
    const evidence =
      integrity || caller.accessRefusal
        ? null
        : await hookEvidence(event, base, {
            env,
            file: run.values.evidence,
            config: connected ? connected.evidence : undefined,
          });
    // Rules that keep no ledger still honour a local `nodrail stop`.
    const stopped =
      runs || caller.accessRefusal || base.controlPlaneStops
        ? null
        : localStop(event, env);
    const options = {
      ...base,
      ...caller,
      ...stopped,
      watch: watch && !integrity && !caller.accessRefusal,
      evidence,
    };
    const prepared = caller.accessRefusal
      ? options
      : await execution.prepare(event, options);
    return () => {
      const decide = (options: LocalHookOptions) =>
        runs ? runHook(event, options, env) : decideToolCall(event, options);
      const result =
        coordination.held && !rulesDeny(event, prepared)
          ? decide({ ...prepared, accessRefusal: coordination.held })
          : decide(prepared);
      return watch && !caller.accessRefusal
        ? { ...(integrity ?? allowQuietly), stderr: result.stderr }
        : result;
    };
  };
}

/** The refusal for a call in a run stopped in the local ledger, or null. */
function localStop(stdin: string, env: Environment) {
  const event = parseEvent(stdin);
  if (!event) return null;
  try {
    const found = ledgerStop(event, env);
    return found
      ? {
          accessRefusal: stopRefusal(found.run, found.stop),
          pausedRun: found.run,
        }
      : null;
  } catch (error) {
    // The ledger couldn't be read: the stop it may hold can't be ignored.
    return {
      accessRefusal: `Nodrail: ${(error as Error).message} So this action is blocked.`,
    };
  }
}

/**
 * Whether the rules alone deny the call, whatever the run holds: then the
 * rule's reason is the one given, ahead of a path lock. Read without
 * recording anything; gates and budgets, which read the run, don't count.
 */
function rulesDeny(event: string, options: LocalHookOptions) {
  const judged = judgeToolCall(event, { ...options, observe: null });
  if (judged.refusal !== undefined) return true;
  const decision = judged.decision;
  return (
    decision?.outcome === "deny" &&
    (decision.reason === "explicit_rule" ||
      decision.reason === "no_matching_rule")
  );
}

function deniedPatch(item: Observed, result: HookResult): Observed {
  const { decision } = item.judged;
  return {
    ...item,
    judged: {
      ...item.judged,
      result,
      decision: decision && {
        ...decision,
        outcome: "deny",
        matchedRuleId: null,
        explanation: "Another change in the same Copilot patch was denied.",
      },
    },
  };
}
