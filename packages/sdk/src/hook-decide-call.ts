// A call's preparation once its run limits have answered: its evidence and
// stop, its budgets, and its path locks, which come after the rules; then
// the decision, in the run's lock.
import { allowQuietly } from "./actions.ts";
import type { HookRun } from "./hook-command.ts";
import type { HookPolicy } from "./hook-policy.ts";
import type { budgetExecution } from "./hook-budget-execution.ts";
import { withWarning } from "./hook-run-limit.ts";
import {
  sendTouches,
  touchPlan,
  type Coordination,
  type TouchPlan,
  type TouchTarget,
} from "./hook-touches.ts";
import { hookEvidence } from "./hook-evidence.ts";
import { hookHistory } from "./hook-history.ts";
import { told } from "./hook-telemetry.ts";
import { readRun } from "./ledger.ts";
import {
  decideToolCall,
  judgeToolCall,
  parseEvent,
  toolIntegrity,
  type LocalHookOptions,
} from "./local-hook.ts";
import { runPlacement, type Environment } from "./run-key.ts";
import { judgeInRun, runHook, stepOf } from "./run-hook.ts";
import { unledgeredStop } from "./run-stop.ts";

/** What preparing a call needs from the hook's evaluation. */
export type CallInput = {
  run: HookRun;
  base: LocalHookOptions;
  env: Environment;
  connected: HookPolicy | null;
  watch: boolean;
  execution: ReturnType<typeof budgetExecution>;
  runs: boolean;
  target: TouchTarget;
};

/** The rest of a call's preparation, once its run limits have answered. */
export async function decideCall(
  event: string,
  input: CallInput,
  context: {
    caller: Partial<
      Pick<
        LocalHookOptions,
        | "caller"
        | "accessRefusal"
        | "accessDenial"
        | "pausedAgents"
        | "admission"
        | "dispatchClaims"
        | "unanswered"
      >
    >;
    accessWarning: string | undefined;
    /** The call is decided: its claims are its own now. */
    done: () => void;
    /** Gives back the dispatch leases the call's admission took. */
    giveBack: () => void;
  },
) {
  const { run, base, env, connected, watch, execution, runs } = input;
  const { caller, accessWarning } = context;
  const coordinated = { document: run.document, connected: !!input.target };
  const integrity = watch ? toolIntegrity(event, base) : null;
  const reads =
    integrity || caller.accessRefusal
      ? { evidence: null, history: null }
      : await readersOf(event, input);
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
    ...reads,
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

/** What the call's gates read: evidence, and the history saved queries answer from. */
async function readersOf(event: string, input: CallInput) {
  const { run, base, env, connected } = input;
  return {
    evidence: await hookEvidence(event, base, {
      env,
      file: run.values.evidence,
      config: connected ? connected.evidence : undefined,
    }),
    history: hookHistory(event, base.document, env),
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
