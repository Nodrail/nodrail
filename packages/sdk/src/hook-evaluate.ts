import { accessChecks } from "./hook-access.ts";
import { allowQuietly, type HookResult } from "./actions.ts";
import type { HookIo, HookRun } from "./hook-command.ts";
import type { HookConnection } from "./hook-connection.ts";
import type { HookPolicy } from "./hook-policy.ts";
import {
  answer,
  decideForHost,
  isSessionHeartbeat,
  type HostEvent,
  type PrepareTool,
} from "./hook-host-event.ts";
import { budgetExecution } from "./hook-budget-execution.ts";
import {
  startNotice,
  telemetryRefusal,
  type StandingTarget,
} from "./hook-budget-standing.ts";
import {
  runLimitGate,
  sendTouches,
  touchPlan,
  type Coordination,
  type TouchPlan,
  type TouchTarget,
} from "./hook-touches.ts";
import { hookEvidence } from "./hook-evidence.ts";
import { reporterOf, sessionOf, sinkOf } from "./hook-reporting.ts";
import { policyDigestWarning } from "./hook-policy-digest.ts";
import { told, type Observed } from "./hook-telemetry.ts";
import { readRun } from "./ledger.ts";
import {
  decideToolCall,
  judgeToolCall,
  parseEvent,
  toolIntegrity,
  type LocalHookOptions,
} from "./local-hook.ts";
import type { Environment } from "./run-key.ts";
import type { Guards } from "./hook-setup.ts";
import { runLimitsOf, telemetryBudgetsOf } from "./policies.ts";
import { protectedPaths } from "./rules-guard.ts";
import { judgeInRun, runHook, runPlacement, stepOf } from "./run-hook.ts";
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
    event: { copilot },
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
  const access = hookAccess(
    run,
    input,
    evidence,
    copilot ? "copilot" : base.host,
  );
  const standing = standingTarget(input.settings, evidence, watch);
  const session = sessionEvent(input.event);
  if (session)
    return answer(
      io,
      await sessionHeartbeat(session, access, () =>
        sessionStanding(session.stdin, run, { standing, env }),
      ),
    );
  const started = await beforeCalls(run, input.event, base, {
    env,
    runs,
    access,
    connected: !!evidence,
    standing,
  });
  if (started) return answer(io, started);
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
    target: touchTarget(input.settings, evidence),
    standing,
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

/** The access check of each call, which also beats for its session. */
function hookAccess(
  run: HookRun,
  input: { env: Environment; settings: HookConnection | null },
  evidence: HookPolicy["evidence"] | undefined,
  host: string,
) {
  return accessChecks(evidence, input.settings, run.values.agent, {
    host,
    env: input.env,
    runLimited: runLimitsOf(run.document).length > 0,
  });
}

/** Where a change's touches go: a project connected to decide in the control plane. */
const touchTarget = (
  settings: HookConnection | null,
  evidence: HookPolicy["evidence"] | undefined,
): TouchTarget => (settings?.decide === "cloud" ? evidence : null);

/**
 * SessionStart, a prompt, a notice, a stop or SessionEnd: a heartbeat for
 * the session, never a decision.
 */
function sessionEvent({ stdin, copilot }: HostEvent) {
  if (copilot || !isSessionHeartbeat(stdin)) return null;
  return {
    stdin,
    start: parseEvent(stdin)?.hook_event_name === "SessionStart",
  };
}

/**
 * Tells the control plane the session is there (or has ended). A session
 * can't be refused, so a full run limit is said to the agent at the start
 * instead: its first call is denied with the same reason until a run ends.
 * Otherwise a start is told a telemetry budget already used up.
 */
async function sessionHeartbeat(
  session: { stdin: string; start: boolean },
  access: ReturnType<typeof accessChecks>,
  standing: () => Promise<HookResult | null>,
): Promise<HookResult> {
  const { accessRefusal } = await access(session.stdin);
  if (!session.start) return allowQuietly;
  if (!accessRefusal) return (await standing()) ?? allowQuietly;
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

/**
 * What a session start or a step is answered with, before any call: null
 * when the event is a call. A Copilot event is never told a standing: its
 * hooks answer in Copilot's own words.
 */
async function beforeCalls(
  run: HookRun,
  { stdin, step, copilot }: HostEvent,
  base: LocalHookOptions,
  context: Parameters<typeof recordHookStep>[2],
) {
  const standing = copilot ? undefined : context.standing;
  const started = await sessionStanding(stdin, run, {
    standing,
    env: context.env,
  });
  if (started || !step) return started;
  return recordHookStep(step, base, { ...context, standing });
}

async function recordHookStep(
  step: string,
  base: LocalHookOptions,
  context: {
    env: Environment;
    runs: boolean;
    access: ReturnType<typeof accessChecks>;
    connected: boolean;
    /** Telemetry budgets: undefined for a host whose steps aren't Claude Code's. */
    standing?: StandingTarget | null;
  },
) {
  if (!context.runs) return allowQuietly;
  const caller = await context.access(step);
  if (caller.accessRefusal || (context.connected && !caller.caller))
    return allowQuietly;
  const recorded = runHook(step, { ...base, ...caller }, context.env);
  if (context.standing === undefined) return recorded;
  // A subagent can't be refused as it starts: it is told, and its calls are denied.
  const notice = startNotice(
    step,
    await telemetryRefusal(step, base, {
      target: context.standing,
      env: context.env,
    }),
  );
  return notice ? { ...recorded, stdout: notice } : recorded;
}

/**
 * Where telemetry budgets are asked about: a project connected to decide in
 * the control plane. Watched, nothing is denied, so nothing is asked.
 */
const standingTarget = (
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
async function sessionStanding(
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

/**
 * The call's refusal before the rules, in order: a stopped run, a full run
 * limit or a paused agent (the access check); a run limit with no control
 * plane to count runs; then a used-up telemetry budget. None of them is
 * one a rule can lift.
 */
async function callerOf(
  event: string,
  checked: Awaited<ReturnType<ReturnType<typeof accessChecks>>>,
  context: {
    coordinated: { document: HookRun["document"]; connected: boolean };
    run: HookRun;
    standing: StandingTarget | null | undefined;
    env: Environment;
  },
) {
  if (checked.accessRefusal) return checked;
  const gate = runLimitGate(event, context.coordinated);
  const refusal =
    gate ??
    (context.standing === undefined
      ? null
      : await telemetryRefusal(event, context.run, {
          target: context.standing,
          env: context.env,
        }));
  return refusal ? { ...checked, accessRefusal: refusal } : checked;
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
  target: TouchTarget;
  /** Where telemetry budgets are asked about; undefined when watched. */
  standing: StandingTarget | null | undefined;
}): PrepareTool {
  const { run, base, env, connected, watch, access, execution, runs } = input;
  const coordinated = { document: run.document, connected: !!input.target };
  return async (event) => {
    const checked = await access(event);
    const caller = await callerOf(event, checked, {
      coordinated,
      run,
      standing: input.standing,
      env,
    });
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
    const stopped = unledgeredStop(event, env, {
      ledgered: runs || !!base.controlPlaneStops,
      refused: !!caller.accessRefusal,
    });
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
    // Path locks come after the rules: only a change they allow tells the
    // control plane what it touches, or takes a lock. Watched, the rules
    // deny nothing, so every change that goes ahead is told.
    const plan = caller.accessRefusal ? null : touchPlan(event, coordinated);
    const allows = () =>
      watch ? !integrity : wouldAllow(event, prepared, { runs, env });
    const asked = plan !== null && allows();
    const coordination: Coordination = asked
      ? await sendTouches(plan, { target: input.target, env })
      : {};
    return () => {
      const decide = (options: LocalHookOptions) =>
        runs ? runHook(event, options, env) : decideToolCall(event, options);
      const locked =
        coordination.refusal ??
        coordination.held ??
        (plan && !asked && locksAsked(plan) && allows() ? raced : undefined);
      const result = decide(
        locked ? { ...prepared, accessRefusal: locked } : prepared,
      );
      return watch && !caller.accessRefusal
        ? { ...(integrity ?? allowQuietly), stderr: result.stderr }
        : result;
    };
  };
}

/**
 * A local stop, for rules that keep no run ledger: where the run's ledger
 * (or the control plane) decides, or the call is refused already, none.
 */
const unledgeredStop = (
  stdin: string,
  env: Environment,
  { ledgered, refused }: { ledgered: boolean; refused: boolean },
) => (ledgered || refused ? null : localStop(stdin, env));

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

/** A change the rules first denied, and allow by the time they decide. */
const raced =
  "Nodrail: this change was allowed only after its path locks were checked, so they weren't asked for. Retry.";

const locksAsked = (plan: TouchPlan) =>
  "refusal" in plan || plan.locks.length > 0;

/**
 * Whether the call would be allowed now: by the rules, the gates and the
 * budgets, with the run's history as it stands, recording nothing. The
 * decision itself is taken later, in the run's lock; if this can't tell,
 * the call is taken to be allowed, so its locks are still asked for.
 */
function wouldAllow(
  event: string,
  options: LocalHookOptions,
  context: { runs: boolean; env: Environment },
) {
  const quiet = { ...options, observe: null };
  try {
    const parsed = parseEvent(event) ?? {};
    const place = context.runs
      ? runPlacement(parsed, context.env, { pin: false })
      : null;
    const judged = place?.run
      ? judgeInRun(
          event,
          quiet,
          {
            run: place.run,
            step: stepOf(parsed, options),
            events: readRun(place.directory, place.run),
          },
          place.cwd,
        )
      : judgeToolCall(event, quiet);
    return told(judged) === "allow";
  } catch {
    return true;
  }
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
