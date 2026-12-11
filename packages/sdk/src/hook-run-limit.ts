// Run limits at the hook. A control plane counts every limit; the hook only
// reads what a dispatch's value is, from its brief, and refuses one it
// can't read. Without one, a limit across the project that counts sessions
// or dispatches is counted here, in this clone's lease store
// (lease-store.ts), by (limit, value); any other limit counts what no
// machine sees alone, so the calls it covers are denied (or, with
// `mode: warn`, said to be uncounted). Which events start and end a
// dispatch is the host adapter's (host-dispatch.ts).
import { randomUUID } from "node:crypto";
import { nonEmptyText, type HookResult } from "./actions.ts";
import { deniesCall } from "./hook-touches.ts";
import {
  callEnd,
  callStart,
  countsCallsHere,
  heldBy,
  holdsSlot,
  perCall,
  subagentEnd,
} from "./call-limits.ts";
import {
  COORDINATION_NEEDS_CONNECTION,
  countedLocally,
  countsCalls,
  limitCount,
  limitPer,
  runLimitReason,
  SESSION_HEARTBEAT_EVENTS,
  type RunLimit,
} from "./coordination-rules.ts";
import type { HostDenial } from "./host-denial.ts";
import { dispatchEnd, dispatchStart, turnEnd } from "./host-dispatch.ts";
import { currentKeys } from "./hook-keys.ts";
import { legacyGroup, type KeyLimitOf } from "./lease-carry.ts";
import {
  admitLeases,
  leaseExpiry,
  releaseLeases,
  renewLeases,
  type FullLease,
  type LeaseClaim,
  type LeaseRelease,
} from "./lease-store.ts";
import { ledgerDirectory, readRun } from "./ledger.ts";
import {
  cannot,
  combined,
  dispatchValues,
  said,
  valueOf,
  type RunLimitAnswer,
} from "./limit-values.ts";
import { parseEvent } from "./local-hook.ts";
import { keysOf, runLimitsOf, type PolicyDocument } from "./policies.ts";
import { nodrailDirectory, runKey, type Environment } from "./run-key.ts";
import { latestStop } from "./run-stop.ts";

export { dispatchValues, type RunLimitAnswer } from "./limit-values.ts";

/** Where the hook is: its policy, whether a control plane counts runs, and its settings. */
export type RunLimitPlace = {
  document: PolicyDocument;
  connected: boolean;
  host?: string;
  env?: Environment;
  now?: Date;
};

const SIGNS_OF_LIFE = new Set<unknown>([
  ...SESSION_HEARTBEAT_EVENTS,
  "PreToolUse",
]);

/** A limit this hook can't count: refused as before, or warned of. */
const uncounted = (limit: RunLimit): RunLimitAnswer =>
  said(
    limit,
    limit.mode === "warn"
      ? `Nodrail: warning: run limit ${limit.id} isn't counted here: ${COORDINATION_NEEDS_CONNECTION}.`
      : `Nodrail: ${COORDINATION_NEEDS_CONNECTION}.`,
  );

/** The limits counted here per key: whose an earlier nodrail's key leases are. */
const keyLimitsOf = (document: PolicyDocument): KeyLimitOf[] =>
  runLimitsOf(document).flatMap((limit) => {
    const key = countedLocally(limit) ? limitPer(limit)?.key : undefined;
    return key === undefined ? [] : [{ id: limit.id, key }];
  });

/** A run named by a session id is never shown, as the control plane doesn't. */
const shown = (run: string) => (run.startsWith("session:") ? null : run);

/** Whether a run was stopped in this repository's ledger (`nodrail stop`). */
export const stoppedIn = (ledger: string) => (run: string) => {
  try {
    return latestStop(readRun(ledger, run)) !== null;
  } catch {
    return false;
  }
};

/** A limit its holders fill, said with the oldest of them. */
export function fullAnswer(
  { limit, active, holder }: FullLease,
  value: string,
  now: Date,
  of: RunLimit,
) {
  const seconds = (ms: number) => Math.max(0, ms / 1000);
  const per = limitPer(of);
  return said(
    of,
    runLimitReason({
      ...of,
      max: limit.max,
      active,
      ...(per ? { value } : {}),
      holder: {
        run: shown(holder.run),
        session: holder.session.slice(0, 12),
        idle_seconds: seconds(now.getTime() - Date.parse(holder.seen_at)),
        expires_in_seconds: seconds(leaseExpiry(holder) - now.getTime()),
      },
    }),
    active,
  );
}

type Here = Required<Pick<RunLimitPlace, "document" | "env" | "now">> & {
  host?: string;
  attemptId: string;
};

/** The call's run and its keys' values, or why its limits can't count it. */
function runOf(
  event: Record<string, unknown>,
  asked: RunLimit[],
  place: Here,
):
  | { run: string; session: string; keys: Record<string, string> }
  | RunLimitAnswer {
  const session = nonEmptyText(event.session_id);
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  try {
    const run = runKey(cwd, session, place.env, { pin: false });
    if (!run || !session)
      return combined(
        asked.map((limit) =>
          cannot(limit, "its run can't be told (it has no session id)"),
        ),
      );
    const keys = currentKeys(cwd, run, place.env, keysOf(place.document));
    return { run, session, keys };
  } catch (error) {
    const why = `its run couldn't be named (${(error as Error).message})`;
    return combined(asked.map((limit) => cannot(limit, why)));
  }
}

type Claim = LeaseClaim & { of: RunLimit };

type Claiming = {
  document: PolicyDocument;
  keys: Record<string, string>;
  start: ReturnType<typeof dispatchStart>;
  /** The call a limit that counts calls holds a slot for. */
  call: ReturnType<typeof callStart> | null;
};

/** What each limit claims for the call, and the ones that refuse it first. */
function claimsOf(asked: RunLimit[], input: Claiming) {
  const answers: RunLimitAnswer[] = [];
  const claims: Claim[] = [];
  const { start } = input;
  const counted = start && !("unsupported" in start) ? start : null;
  for (const limit of asked) {
    const held = heldBy(limit, input);
    if ("answer" in held) {
      answers.push(held.answer);
      continue;
    }
    const valued = valueOf(limit, { ...input, start: counted });
    if ("answer" in valued) answers.push(valued.answer);
    if (!("value" in valued)) continue;
    const field = limitPer(limit)?.brief;
    claims.push({
      of: limit,
      limit: {
        id: limit.id,
        max: limit.max,
        mode: limit.mode,
        count: limitCount(limit),
      },
      value: valued.value,
      ...held,
      ...(field !== undefined && valued.raw !== undefined
        ? { legacy: legacyGroup(limit.id, field, valued.raw) }
        : {}),
    });
  }
  return { answers, claims };
}

/** Only a sign of life: what its session holds is renewed. */
function renew(event: Record<string, unknown>, place: Here) {
  const session = nonEmptyText(event.session_id);
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  try {
    if (session)
      renewLeases(
        nodrailDirectory(cwd, place.env),
        session,
        place.now,
        keyLimitsOf(place.document),
      );
  } catch {
    // One renewal missed: a lease runs out only after a long silence.
  }
}

/**
 * The limits this machine counts, for one sign of life of a session: the
 * leases its run and, on a dispatch, the dispatch take, keep or give back,
 * and the limits it finds full. Locally any declared key counts, shared or
 * not: its value never leaves the machine here.
 */
function countHere(
  event: Record<string, unknown>,
  limits: RunLimit[],
  place: Here,
): RunLimitAnswer {
  const pre = event.hook_event_name === "PreToolUse";
  const start = pre ? dispatchStart(event, place.host) : null;
  // A limit that counts calls asks only of a call its matcher covers.
  const holding = pre
    ? limits.filter(
        (limit) =>
          countsCalls(limit) && holdsSlot(limit, event, place.host, place.now),
      )
    : [];
  const call = holding.length ? callStart(event) : null;
  // Dispatch limits say nothing of a call that starts none.
  const asked = limits.filter((limit) =>
    countsCalls(limit)
      ? holding.includes(limit)
      : limitCount(limit) !== "dispatches" || start,
  );
  if (!asked.length) return (renew(event, place), {});
  const named = runOf(event, asked, place);
  if (!("run" in named)) return named;
  const { answers, claims } = claimsOf(asked, {
    document: place.document,
    keys: named.keys,
    start,
    call,
  });
  // Refused before counting: nothing is taken.
  if (answers.some((answer) => answer.refusal)) return combined(answers);
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  let result: ReturnType<typeof admitLeases>;
  try {
    result = admitLeases(nodrailDirectory(cwd, place.env), {
      session: named.session,
      run: named.run,
      now: place.now,
      claims,
      counted: limits
        .filter((limit) => !perCall(limit))
        .map((limit) => limit.id),
      attempt: place.attemptId,
      agent: nonEmptyText(event.agent_id) ?? undefined,
      stopped: stoppedIn(ledgerDirectory(cwd, place.env)),
      keyLimits: keyLimitsOf(place.document),
    });
  } catch (error) {
    const why = `its lease couldn't be kept (${(error as Error).message})`;
    return combined([...answers, ...claims.map(({ of }) => cannot(of, why))]);
  }
  for (const full of result.full) {
    const claim = claims.find((each) => each.limit.id === full.limit.id)!;
    answers.push(fullAnswer(full, claim.value, place.now, claim.of));
  }
  const dispatched =
    result.created && claims.some((claim) => claim.call !== undefined);
  return combined([
    ...answers,
    ...(dispatched ? [{ dispatchClaims: [place.attemptId] }] : []),
  ]);
}

/**
 * Gives back what the host says has ended: a dispatch at its outcome, a
 * session's dispatches as its turn ends, and all it holds as it ends.
 * Never blocks: what isn't given back now still runs out on its own.
 */
function giveBack(
  event: Record<string, unknown>,
  env: Environment,
  keyLimits?: readonly KeyLimitOf[],
  calls = false,
) {
  // Any call's outcome ends its place, when a limit here counts calls.
  const ended = dispatchEnd(event) ?? (calls ? callEnd(event) : null);
  const turn = turnEnd(event);
  const subagent = subagentEnd(event);
  if (!ended && !turn && !subagent) return null;
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  const release: LeaseRelease = ended
    ? { session: ended.session, call: ended.call }
    : turn
      ? { session: turn, dispatches: event.hook_event_name !== "SessionEnd" }
      : subagent!;
  try {
    releaseLeases(nodrailDirectory(cwd, env), release, keyLimits);
    return null;
  } catch (error) {
    return `Nodrail: a run limit lease couldn't be given back (${(error as Error).message}); it stays counted until it runs out.\n`;
  }
}

/**
 * A subagent's stop gives back what its calls hold; what can't be given
 * back is said. Asked before its step is recorded, as a step can't always be.
 */
export function releaseSubagentCalls(
  event: Record<string, unknown>,
  env: Environment,
) {
  return subagentEnd(event) ? giveBack(event, env) : null;
}

/** A dispatch's outcome gives its lease back; what can't be given back is said. */
export function releaseDispatchOutcome(
  event: Record<string, unknown>,
  place: { env: Environment; document?: PolicyDocument },
) {
  const calls = !!place.document && countsCallsHere(place.document);
  return dispatchEnd(event) || (calls && callEnd(event))
    ? giveBack(
        event,
        place.env,
        place.document && keyLimitsOf(place.document),
        calls,
      )
    : null;
}

/** Gives back the leases one admission took, once its call is denied after all. */
export function rollbackDeniedDispatch(
  place: { cwd: string; env: Environment },
  attempts: string[] | undefined,
  result?: HookResult,
) {
  if (
    !attempts?.length ||
    (result && !deniesCall(result) && result.exitCode === 0)
  )
    return;
  try {
    const directory = nodrailDirectory(place.cwd, place.env);
    for (const attempt of attempts) releaseLeases(directory, { attempt });
  } catch {
    // Unresolved claims stay counted until the session stops or ends.
  }
}

/** On a call, the limits no machine counts alone: refused, or warned of. */
function notCountedHere(
  event: Record<string, unknown>,
  limits: RunLimit[],
  host: string | undefined,
) {
  if (event.hook_event_name !== "PreToolUse") return [];
  const dispatching = dispatchStart(event, host) !== null;
  return limits
    .filter(
      (limit) =>
        !countedLocally(limit) &&
        (limitCount(limit) !== "dispatches" || dispatching),
    )
    .map(uncounted);
}

/**
 * Run limits for a hook, asked before the rules on every sign of life of
 * a session (a call, its start, a prompt, a notice, a stop; its end gives
 * its leases back). Connected, only a dispatch's brief is read here; the
 * control plane counts. Only a call (PreToolUse) can be refused; any other
 * event is told what a call would be.
 */
export function runLimitGate(
  stdin: string,
  place: RunLimitPlace,
): RunLimitAnswer {
  const limits = runLimitsOf(place.document);
  if (!limits.length) return {};
  if (place.connected) return dispatchValues(stdin, place).answer;
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  const name = event?.hook_event_name;
  if (!event || !SIGNS_OF_LIFE.has(name)) return {};
  const env = place.env ?? process.env;
  const here = limits.filter(countedLocally);
  if (here.length)
    giveBack(event, env, keyLimitsOf(place.document), here.some(countsCalls));
  if (name === "SessionEnd") return {};
  const answers = notCountedHere(event, limits, place.host);
  const attemptId = randomUUID();
  if (here.length)
    answers.push(
      countHere(event, here, {
        document: place.document,
        env,
        now: place.now ?? new Date(),
        host: place.host,
        attemptId,
      }),
    );
  const answer = combined(answers);
  // Refused by another limit: what this attempt took is given back.
  if (answer.refusal && answer.dispatchClaims?.length) {
    rollbackDeniedDispatch(
      { cwd: nonEmptyText(event.cwd) ?? process.cwd(), env },
      answer.dispatchClaims,
    );
    const { dispatchClaims: _, ...rest } = answer;
    return rest;
  }
  return answer;
}

/** Where a hook's run limits are asked: its policy and clock. */
export const runLimitPlace = (
  run: { document: PolicyDocument; now: Date },
  options: { host?: string; keyHost?: string },
  connected: boolean,
  env: Environment,
): RunLimitPlace => ({
  document: run.document,
  connected,
  host: options.keyHost ?? options.host,
  env,
  now: run.now,
});

/**
 * The access check's answer with the run limits' own: their refusal, as
 * what denies the call, or their warning next to the access check's.
 */
export function withRunLimits<
  T extends {
    accessRefusal?: string;
    accessDenial?: HostDenial;
    accessWarning?: string;
  },
>(access: T, gate: RunLimitAnswer): T {
  const claims = gate.dispatchClaims
    ? { dispatchClaims: gate.dispatchClaims }
    : {};
  if (gate.refusal)
    return {
      ...access,
      ...claims,
      accessRefusal: gate.refusal,
      ...(gate.denial ? { accessDenial: gate.denial } : {}),
    };
  const warning = [access.accessWarning, gate.warning]
    .filter(Boolean)
    .join("\n");
  return warning
    ? { ...access, ...claims, accessWarning: warning }
    : { ...access, ...claims };
}

/** A call a full run limit only warns of: it goes ahead, told so. */
export const withWarning = (
  result: HookResult,
  warning: string | undefined,
): HookResult =>
  warning ? { ...result, stderr: `${result.stderr}${warning}\n` } : result;
