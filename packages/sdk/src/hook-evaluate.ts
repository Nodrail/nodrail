import { accessChecks } from "./hook-access.ts";
import type { HostDenial } from "./host-denial.ts";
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
import {
  startNotice,
  telemetryDenial,
  telemetryRefusal,
  type StandingTarget,
} from "./hook-budget-standing.ts";
import { rollbackDeniedDispatch } from "./dispatch-leases.ts";
import { nonEmptyText } from "./text.ts";
import {
  runLimitGate,
  runLimitPlace,
  withRunLimits,
  withWarning,
} from "./hook-run-limit.ts";
import {
  sendTouches,
  touchSettling,
  touchTarget,
  touchPlan,
  type Coordination,
  type TouchPlan,
  type TouchTarget,
} from "./hook-touches.ts";
import { hookEvidence } from "./hook-evidence.ts";
import { hasIssueRunLimit } from "./hook-issue.ts";
import { reportingHooks, reportingSink } from "./hook-reporting.ts";
import { told, type Observed } from "./hook-telemetry.ts";
import { readRun } from "./ledger.ts";
import {
  decideToolCall,
  judgeToolCall,
  parseEvent,
  toolIntegrity,
  type LocalHookOptions,
} from "./local-hook.ts";
import { runPlacement, type Environment } from "./run-key.ts";
import type { Guards } from "./hook-setup.ts";
import { runLimitsOf } from "./policies.ts";
import { protectedPaths } from "./rules-guard.ts";
import { judgeInRun, runHook, stepOf } from "./run-hook.ts";
import { connectedStops, unledgeredStop } from "./run-stop.ts";
import {
  sessionEvent,
  sessionHeartbeat,
  sessionStanding,
  standingTarget,
} from "./hook-session.ts";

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
  const sink = reportingSink(run, io, input.settings, evidence?.token);
  const base = {
    ...hookOptions(run, guards),
    ...reportingHooks(run, io, sink, input),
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
  const target = touchTarget(input.settings, evidence);
  const started = await beforeCalls(run, input.event, base, {
    env,
    runs,
    access,
    connected: !!evidence,
    standing,
    target,
  });
  const touches = touchSettling(input.event, { target, env });
  // The turn is over: a call that told its touches and never ran takes them back.
  await touches.settle(null);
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
    target,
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
  // Denied after its touches were told: the change won't happen.
  await touches.settle(decided);
  return answer(io, decided);
}

/** The access check of each call, which also beats for its session. */
function hookAccess(
  run: HookRun,
  input: {
    env: Environment;
    settings: HookConnection | null;
    guards: Guards;
  },
  evidence: HookPolicy["evidence"] | undefined,
  host: string,
) {
  return accessChecks(evidence, input.settings, run.values.agent, {
    host,
    env: input.env,
    runLimited: runLimitsOf(run.document).length > 0,
    issues: {
      issuePattern: input.guards.issuePattern,
      issuesOff: input.guards.issuesOff,
      defaultIssuePattern: hasIssueRunLimit(run.document),
    },
  });
}

/**
 * What a session's heartbeat, a session start or a step is answered
 * with, before any call: null
 * when the event is a call. A Copilot event is never told a standing: its
 * hooks answer in Copilot's own words.
 */
async function beforeCalls(
  run: HookRun,
  event: HostEvent,
  base: LocalHookOptions,
  context: Parameters<typeof recordHookStep>[2] & { target: TouchTarget },
) {
  const standing = event.copilot ? undefined : context.standing;
  const told = () =>
    sessionStanding(event.stdin, run, { standing, env: context.env });
  // A session's heartbeat, never a decision: it keeps its place (or lease).
  const session = sessionEvent(event);
  const limited = runLimitPlace(run, base, !!context.target, context.env);
  if (session) return sessionHeartbeat(session, context.access, told, limited);
  const started = await told();
  if (started || !event.step) return started;
  return recordHookStep(event.step, base, { ...context, standing });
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
  access: Awaited<ReturnType<ReturnType<typeof accessChecks>>>,
  context: {
    limited: Parameters<typeof runLimitGate>[1];
    run: HookRun;
    standing: StandingTarget | null | undefined;
    env: Environment;
  },
) {
  if (access.accessRefusal) return access;
  const checked = withRunLimits(access, runLimitGate(event, context.limited));
  if (checked.accessRefusal) return checked;
  const budget =
    context.standing === undefined
      ? null
      : await telemetryDenial(event, context.run, {
          target: context.standing,
          env: context.env,
        });
  if (!budget) return checked;
  return {
    ...checked,
    accessRefusal: budget.reason,
    ...(budget.budget
      ? {
          accessDenial: {
            kind: "telemetry_budget",
            id: budget.budget,
          } as HostDenial,
        }
      : {}),
  };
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
  const { run, base, env, access } = input;
  const limited = runLimitPlace(run, base, !!input.target, env);
  return async (event) => {
    // Grouped dispatch claims are taken before the rules: until the call is
    // decided, an exception gives them back, so none leaks a slot.
    let claims: string[] | undefined;
    let decided = false;
    const giveBack = () => {
      if (decided || !claims?.length) return;
      const parsed = parseEvent(event) ?? {};
      rollbackDeniedDispatch(
        { cwd: nonEmptyText(parsed.cwd) ?? process.cwd(), env },
        claims,
      );
    };
    try {
      const { accessWarning, ...caller } = await callerOf(
        event,
        await access(event),
        { limited, run, standing: input.standing, env },
      );
      claims = (caller as { dispatchClaims?: string[] }).dispatchClaims;
      return await decideCall(
        event,
        { ...input, limited },
        {
          caller,
          accessWarning,
          done: () => {
            decided = true;
          },
          giveBack,
        },
      );
    } catch (error) {
      giveBack();
      throw error;
    }
  };
}

/** The rest of a call's preparation, once its run limits have answered. */
async function decideCall(
  event: string,
  input: Parameters<typeof prepareCalls>[0] & {
    limited: ReturnType<typeof runLimitPlace>;
  },
  context: {
    caller: Omit<Awaited<ReturnType<typeof callerOf>>, "accessWarning">;
    accessWarning: string | undefined;
    done: () => void;
    giveBack: () => void;
  },
) {
  const { run, base, env, connected, watch, execution, runs } = input;
  const { caller, accessWarning } = context;
  const coordinated = { document: run.document, connected: !!input.target };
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
    const decide = (options: LocalHookOptions) => {
      try {
        // runHook gives back what a denied call claimed; past here, the call owns them.
        const result = runs
          ? runHook(event, options, env)
          : decideToolCall(event, options);
        context.done();
        return result;
      } catch (error) {
        context.giveBack();
        throw error;
      }
    };
    const locked =
      coordination.refusal ??
      coordination.held ??
      (plan && !asked && locksAsked(plan) && allows() ? raced : undefined);
    const result = withWarning(
      decide(locked ? lockedOut(prepared, coordination, locked) : prepared),
      accessWarning,
    );
    return watch && !caller.accessRefusal
      ? { ...(integrity ?? allowQuietly), stderr: result.stderr }
      : result;
  };
}

/** A change its path locks refuse: a held lock is named as what denied it. */
const lockedOut = (
  prepared: LocalHookOptions,
  coordination: Coordination,
  locked: string,
): LocalHookOptions => ({
  ...prepared,
  accessRefusal: locked,
  ...(coordination.held && coordination.lock
    ? { accessDenial: { kind: "path_lock", id: coordination.lock } }
    : {}),
});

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
