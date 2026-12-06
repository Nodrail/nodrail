// Run limits at a hook without a control plane. A limit across a project or
// the environment counts runs no machine sees alone, so the calls it covers
// are denied (or, with `mode: warn`, said to be uncounted). A limit across
// `key.<name>` counts the live sessions of one value of that key, and this
// machine sees those of its repository: it keeps them as lease files
// (key-leases.ts), so a second session on a value is refused, or warned,
// without Cloud.
import { nonEmptyText, type HookResult } from "./actions.ts";
import { randomUUID } from "node:crypto";
import {
  COORDINATION_NEEDS_CONNECTION,
  limitKey,
  runLimitReason,
  SESSION_HEARTBEAT_EVENTS,
  type RunLimit,
} from "./coordination-rules.ts";
import type { HostDenial } from "./host-denial.ts";
import { leaseKey, releaseKeyLeases, type FullKeyLimit } from "./key-leases.ts";
import {
  releaseDispatchSession,
  renewDispatchSession,
  rollbackDispatchAttempt,
} from "./dispatch-leases.ts";
import { groupedDispatchLimit } from "./grouped-dispatch.ts";
import { currentKeys } from "./hook-keys.ts";
import { ledgerDirectory, readRun } from "./ledger.ts";
import { parseEvent } from "./local-hook.ts";
import { keysOf, runLimitsOf, type PolicyDocument } from "./policies.ts";
import { nodrailDirectory, runKey, type Environment } from "./run-key.ts";
import { latestStop } from "./run-stop.ts";
import { sessionRef } from "./session-ref.ts";

/** What run limits say of a call: it is refused, or it goes ahead warned. */
export type RunLimitAnswer = {
  refusal?: string;
  denial?: HostDenial;
  warning?: string;
  /** Private rollback handles carried into policy evaluation. */
  dispatchClaims?: string[];
};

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

/** A limit's refusal, or its warning when it only warns. */
const said = (
  limit: RunLimit,
  reason: string,
  counts: { active: number } = { active: 0 },
): RunLimitAnswer =>
  limit.mode === "warn"
    ? { warning: reason }
    : {
        refusal: reason,
        denial: {
          kind: "run_limit",
          id: limit.id,
          active: counts.active,
          max: limit.max,
        },
      };

/** The first refusal, else every warning, one per line. */
function combined(answers: RunLimitAnswer[]): RunLimitAnswer {
  const refused = answers.find((answer) => answer.refusal);
  const dispatchClaims = [
    ...new Set(answers.flatMap((answer) => answer.dispatchClaims ?? [])),
  ];
  if (refused)
    return {
      ...refused,
      ...(dispatchClaims.length ? { dispatchClaims } : {}),
    };
  const warnings = answers.flatMap((answer) =>
    answer.warning ? [answer.warning] : [],
  );
  return {
    ...(warnings.length ? { warning: warnings.join("\n") } : {}),
    ...(dispatchClaims.length ? { dispatchClaims } : {}),
  };
}

/** A limit this hook can't count: refused as before, or warned of. */
const uncounted = (limit: RunLimit): RunLimitAnswer =>
  said(
    limit,
    limit.mode === "warn"
      ? `Nodrail: warning: run limit ${limit.id} isn't counted here: ${COORDINATION_NEEDS_CONNECTION}.`
      : `Nodrail: ${COORDINATION_NEEDS_CONNECTION}.`,
  );

/** A limit per key whose run can't be told: refused, or warned of. */
const unplaced = (limit: RunLimit, why: string) =>
  said(
    limit,
    limit.mode === "warn"
      ? `Nodrail: warning: run limit ${limit.id} can't count this call: ${why}.`
      : `Nodrail: run limit ${limit.id} counts sessions per ${limitKey(limit)}, and ${why}, so this call is blocked.`,
  );

/** What a lease is for: one value of one key. Hashed into its file's name. */
const leaseOf = (name: string, value: string) => `${name}=${value}`;

/** A run named by a session id is never shown, as the control plane doesn't. */
const shown = (run: string) => (run.startsWith("session:") ? null : run);

/** Whether a run was stopped in this repository's ledger (`nodrail stop`). */
function stoppedIn(ledger: string) {
  return (run: string) => {
    try {
      return latestStop(readRun(ledger, run)) !== null;
    } catch {
      return false;
    }
  };
}

/**
 * The limits per key for one sign of life of a session: its lease on each
 * value its run has taken or renewed, and the limits it finds full. A run
 * with no value for a key isn't counted by that key's limits, unless one
 * requires a value. Locally any declared key counts, shared or not: its
 * value never leaves the machine here.
 */
function keyLimits(
  event: Record<string, unknown>,
  limits: RunLimit[],
  place: Required<Pick<RunLimitPlace, "document" | "env" | "now">>,
): RunLimitAnswer {
  const session = nonEmptyText(event.session_id);
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  const { env, now } = place;
  let run: string | null;
  let values: Record<string, string> = {};
  try {
    run = runKey(cwd, session, env, { pin: false });
    if (run) values = currentKeys(cwd, run, env, keysOf(place.document));
  } catch (error) {
    const why = `its run couldn't be named (${(error as Error).message})`;
    return combined(limits.map((limit) => unplaced(limit, why)));
  }
  if (!run || !session)
    return combined(
      limits.map((limit) =>
        unplaced(limit, "this call's run can't be told (it has no session id)"),
      ),
    );
  const byKey = new Map<string, RunLimit[]>();
  for (const limit of limits) {
    const name = limitKey(limit)!;
    byKey.set(name, [...(byKey.get(name) ?? []), limit]);
  }
  const held = [...byKey.keys()].flatMap((name) =>
    values[name] ? [leaseOf(name, values[name])] : [],
  );
  // A session holds a place on the values it works on now, and no other.
  // Best effort: a lease not given back still runs out on its own.
  let leases: string | null = null;
  try {
    leases = nodrailDirectory(cwd, env);
    releaseKeyLeases(leases, sessionRef(session), held);
  } catch {
    // Kept until its lease runs out.
  }
  const answers: RunLimitAnswer[] = [];
  for (const [name, perKey] of byKey) {
    const value = values[name];
    if (!value) {
      for (const limit of perKey.filter((each) => each.require_key))
        answers.push(
          said(
            limit,
            runLimitReason({
              ...limit,
              active: 0,
              missing_key: true,
            }),
          ),
        );
      continue;
    }
    let full: FullKeyLimit[];
    try {
      full = leaseKey(leases ?? nodrailDirectory(cwd, env), {
        key: leaseOf(name, value),
        session: sessionRef(session),
        run,
        limits: perKey,
        now,
        stopped: stoppedIn(ledgerDirectory(cwd, env)),
      });
    } catch (error) {
      const why = `the lease on ${name} ${value} couldn't be kept (${(error as Error).message})`;
      answers.push(...perKey.map((limit) => unplaced(limit, why)));
      continue;
    }
    answers.push(...full.map((item) => fullAnswer(item, value, now)));
  }
  return combined(answers);
}

/** A limit per key that its live sessions fill, said with the oldest of them. */
function fullAnswer(
  { limit, active, holder }: FullKeyLimit,
  value: string,
  now: Date,
) {
  const seconds = (from: number, to: number) => Math.max(0, (to - from) / 1000);
  const full = limit as RunLimit;
  return said(
    full,
    runLimitReason({
      id: full.id,
      max: full.max,
      active,
      across: full.across,
      key: value,
      ...(full.mode ? { mode: full.mode } : {}),
      holder: {
        run: shown(holder.run),
        idle_seconds: seconds(Date.parse(holder.seen), now.getTime()),
        expires_in_seconds: seconds(now.getTime(), Date.parse(holder.expires)),
      },
    }),
    { active },
  );
}

/** As a session ends, its leases are given back: each value is free at once. */
function endSession(event: Record<string, unknown>, env: Environment) {
  const session = nonEmptyText(event.session_id);
  if (!session) return;
  try {
    const cwd = nonEmptyText(event.cwd) ?? process.cwd();
    releaseKeyLeases(nodrailDirectory(cwd, env), sessionRef(session));
  } catch {
    // Not given back now, the lease still runs out on its own.
  }
}

function endGroupedDispatches(
  event: Record<string, unknown>,
  env: Environment,
) {
  const sessionId = nonEmptyText(event.session_id);
  if (!sessionId) return;
  try {
    const cwd = nonEmptyText(event.cwd) ?? process.cwd();
    releaseDispatchSession(nodrailDirectory(cwd, env), sessionId);
  } catch {
    // Kept until the session's next stop or end, or its lease's expiry.
  }
}

/**
 * A sign of life of a session, for its grouped dispatch leases. Its Stop
 * ends the turn, and a synchronous dispatch never outlives its turn: what
 * it still holds was never run (refused at the permission prompt, denied
 * by another hook, interrupted), so it is given back, as path locks' are.
 * A resumed session's earlier process is gone, and so are its dispatches.
 * A Stop that carries `agent_id` is a subagent's, not the parent turn's:
 * it ends nothing, and only renews. Any other sign of life renews too, and
 * leases expire only once the session stays quiet. A dispatch the person
 * moves to the background mid-flight outlives its turn, and loses its slot
 * at that turn's Stop.
 */
function groupedSignOfLife(
  event: Record<string, unknown>,
  env: Environment,
  now: Date,
) {
  const name = event.hook_event_name;
  const turnStop = name === "Stop" && event.agent_id === undefined;
  if (turnStop || (name === "SessionStart" && event.source === "resume"))
    return endGroupedDispatches(event, env);
  const sessionId = nonEmptyText(event.session_id);
  if (!sessionId) return;
  try {
    const cwd = nonEmptyText(event.cwd) ?? process.cwd();
    renewDispatchSession(nodrailDirectory(cwd, env), sessionId, now);
  } catch {
    // One renewal missed: the lease runs out only after a long silence.
  }
}

function rollBackRefusedDispatch(
  event: Record<string, unknown>,
  answer: RunLimitAnswer,
  env: Environment,
  attemptId: string,
) {
  if (answer.refusal && answer.dispatchClaims?.includes(attemptId)) {
    const cwd = nonEmptyText(event.cwd) ?? process.cwd();
    try {
      rollbackDispatchAttempt(nodrailDirectory(cwd, env), attemptId);
    } catch {
      // A missed rollback leaves the attempted slot counted.
    }
  }
  return answer;
}

function finishSession(
  event: Record<string, unknown>,
  perKey: RunLimit[],
  env: Environment,
) {
  if (perKey.length) endSession(event, env);
  endGroupedDispatches(event, env);
}

/**
 * Run limits for a hook without a control plane, asked before the rules on
 * every sign of life of a session (a call, its start, a prompt, a notice,
 * a stop; its end gives its leases back). A connected hook asks the control
 * plane instead, and this says nothing. Only a call (PreToolUse) can be
 * refused; any other event is told what a call would be.
 */
export function runLimitGate(
  stdin: string,
  place: RunLimitPlace,
): RunLimitAnswer {
  if (place.connected) return {};
  const limits = runLimitsOf(place.document);
  if (!limits.length) return {};
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  const name = event?.hook_event_name;
  const env = place.env ?? process.env;
  const perKey = limits.filter((limit) => limitKey(limit) !== null);
  if (name === "SessionEnd") {
    finishSession(event!, perKey, env);
    return {};
  }
  if (!event || !SIGNS_OF_LIFE.has(name)) return {};
  const now = place.now ?? new Date();
  if (limits.some((limit) => limit.group_by))
    groupedSignOfLife(event, env, now);
  const call =
    name === "PreToolUse"
      ? callLimits(event, limits, { ...place, env, now })
      : null;
  const answers = call ? [...call.answers] : [];
  if (perKey.length)
    answers.push(
      keyLimits(event, perKey, { document: place.document, env, now }),
    );
  const answer = combined(answers);
  return call
    ? rollBackRefusedDispatch(event, answer, env, call.attemptId)
    : answer;
}

/**
 * What a call is told by limits across a project or environment: those it
 * can't count say so, as they always have, and grouped ones claim a
 * dispatch under this attempt.
 */
function callLimits(
  event: Record<string, unknown>,
  limits: RunLimit[],
  place: RunLimitPlace & { env: Environment; now: Date },
) {
  const attemptId = randomUUID();
  const answers = [
    ...limits
      .filter((limit) => limitKey(limit) === null && !limit.group_by)
      .map(uncounted),
    ...limits.flatMap((limit) =>
      limit.group_by
        ? [
            groupedDispatchLimit(event, place.document, limit, {
              env: place.env,
              host: place.host,
              now: place.now,
              attemptId,
            }),
          ]
        : [],
    ),
  ];
  return { answers, attemptId };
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
