// Run limits at a hook without a control plane. A limit across a project or
// the environment counts runs no machine sees alone, so the calls it covers
// are denied (or, with `mode: warn`, said to be uncounted). A limit across
// an issue counts the live sessions of that issue, and this machine sees
// those of its repository: it keeps them as lease files (issue-leases.ts),
// so a second session on an issue is refused, or warned, without Cloud.
import { nonEmptyText, type HookResult } from "./actions.ts";
import { randomUUID } from "node:crypto";
import {
  COORDINATION_NEEDS_CONNECTION,
  runLimitReason,
  SESSION_HEARTBEAT_EVENTS,
  type RunLimit,
} from "./coordination-rules.ts";
import type { HostDenial } from "./host-denial.ts";
import {
  leaseIssue,
  releaseIssueLeases,
  type FullIssueLimit,
} from "./issue-leases.ts";
import {
  releaseDispatchSession,
  renewDispatchSession,
  rollbackDispatchAttempt,
} from "./dispatch-leases.ts";
import { groupedDispatchLimit } from "./grouped-dispatch.ts";
import { currentIssue, type IssueSettings } from "./hook-issue.ts";
import { ledgerDirectory, readRun } from "./ledger.ts";
import { parseEvent } from "./local-hook.ts";
import { runLimitsOf, type PolicyDocument } from "./policies.ts";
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
  /**
   * nodrail.yaml's `runs:`: how a branch's issue key is read, or none.
   * Locally any key counts, even one only read with the default pattern,
   * which never leaves the machine.
   */
  issues?: IssueSettings;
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

/** A limit per issue whose run can't be told: refused, or warned of. */
const unplaced = (limit: RunLimit, why: string) =>
  said(
    limit,
    limit.mode === "warn"
      ? `Nodrail: warning: run limit ${limit.id} can't count this call: ${why}.`
      : `Nodrail: run limit ${limit.id} counts sessions per issue, and ${why}, so this call is blocked.`,
  );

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
 * The limits per issue for one sign of life of a session: its lease on the
 * run's issue taken or renewed, and the limits it finds full. A run with no
 * issue key isn't counted, unless a limit requires one.
 */
function issueLimits(
  event: Record<string, unknown>,
  limits: RunLimit[],
  place: Required<Pick<RunLimitPlace, "issues" | "env" | "now">>,
): RunLimitAnswer {
  const session = nonEmptyText(event.session_id);
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  const { env, issues, now } = place;
  let run: string | null;
  let issue: string | undefined;
  try {
    run = runKey(cwd, session, env, { pin: false });
    issue = run ? currentIssue(cwd, run, env, issues)?.issue : undefined;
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
  // A session holds a place on the issue it works on now, and no other.
  // Best effort: a lease not given back still runs out on its own.
  let leases: string | null = null;
  try {
    leases = nodrailDirectory(cwd, env);
    releaseIssueLeases(leases, sessionRef(session), issue ?? null);
  } catch {
    // Kept until its lease runs out.
  }
  if (!issue)
    return combined(
      limits
        .filter((limit) => limit.require_issue)
        .map((limit) =>
          said(
            limit,
            runLimitReason({
              ...limit,
              active: 0,
              across: "issue",
              missing_issue: true,
            }),
          ),
        ),
    );
  let full;
  try {
    full = leaseIssue(leases ?? nodrailDirectory(cwd, env), {
      issue,
      session: sessionRef(session),
      run,
      limits,
      now,
      stopped: stoppedIn(ledgerDirectory(cwd, env)),
    });
  } catch (error) {
    const why = `the issue's lease couldn't be kept (${(error as Error).message})`;
    return combined(limits.map((limit) => unplaced(limit, why)));
  }
  return combined(full.map((item) => fullAnswer(item, issue, now)));
}

/** A limit per issue that its live sessions fill, said with the oldest of them. */
function fullAnswer(
  { limit, active, holder }: FullIssueLimit,
  issue: string,
  now: Date,
) {
  const seconds = (from: number, to: number) => Math.max(0, (to - from) / 1000);
  return said(
    limit as RunLimit,
    runLimitReason({
      id: limit.id,
      max: limit.max,
      active,
      across: "issue",
      issue,
      ...(limit.mode ? { mode: limit.mode } : {}),
      holder: {
        run: shown(holder.run),
        idle_seconds: seconds(Date.parse(holder.seen), now.getTime()),
        expires_in_seconds: seconds(now.getTime(), Date.parse(holder.expires)),
      },
    }),
    { active },
  );
}

/** As a session ends, its leases are given back: the issue is free at once. */
function endSession(event: Record<string, unknown>, env: Environment) {
  const session = nonEmptyText(event.session_id);
  if (!session) return;
  try {
    const cwd = nonEmptyText(event.cwd) ?? process.cwd();
    releaseIssueLeases(nodrailDirectory(cwd, env), sessionRef(session));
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
  perIssue: RunLimit[],
  env: Environment,
) {
  if (perIssue.length) endSession(event, env);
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
  const perIssue = limits.filter((limit) => limit.across === "issue");
  if (name === "SessionEnd") {
    finishSession(event!, perIssue, env);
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
  if (perIssue.length)
    answers.push(
      issueLimits(event, perIssue, { env, issues: place.issues ?? {}, now }),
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
      .filter((limit) => limit.across !== "issue" && !limit.group_by)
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

/** Where a hook's run limits are asked: its policy, clock and issue settings. */
export const runLimitPlace = (
  run: { document: PolicyDocument; now: Date },
  options: IssueSettings & { host?: string; keyHost?: string },
  connected: boolean,
  env: Environment,
): RunLimitPlace => ({
  document: run.document,
  connected,
  host: options.keyHost ?? options.host,
  env,
  issues: {
    issuePattern: options.issuePattern ?? null,
    issuesOff: options.issuesOff ?? false,
  },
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
