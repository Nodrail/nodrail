import { randomUUID } from "node:crypto";
import { z } from "zod";
import { nonEmptyText } from "./actions.ts";
import {
  countedByServer,
  limitCount,
  type RunLimit,
  runLimitCounts,
  runLimitReason,
  runLimitScope,
  SESSION_HEARTBEAT_EVENTS,
} from "./coordination-rules.ts";
import { callKey } from "./decision-report.ts";
import { callerCandidate } from "./hook-caller.ts";
import { MAIN_AGENT as SESSION_AGENT } from "./runs.ts";
import { dispatchEnd } from "./host-dispatch.ts";
import { dispatchValues, fullOnMachine, pastLimit } from "./hook-run-limit.ts";
import { combined, type RunLimitAnswer } from "./limit-values.ts";
import {
  notCounted,
  sharedCalls,
  sharedCallLimits,
  type SharedCallsSent,
} from "./shared-calls.ts";
import { runLimitsOf, type PolicyDocument } from "./policies.ts";
import type { RemoteConfig } from "./evidence-remote.ts";
import type { HookConnection } from "./hook-connection.ts";
import { policyRefusal } from "./hook-policy-error.ts";
import { parseEvent } from "./local-hook.ts";
import { runKey, type Environment } from "./run-key.ts";
import { currentKeys } from "./hook-keys.ts";
import { sharedKeys, type KeyDeclarations } from "./keys.ts";
import { sessionRef } from "./session-ref.ts";
import { stopRefusal } from "./run-stop.ts";
import type { WatchedDenial } from "./run-watched.ts";
import { stopDenial, type HostDenial } from "./host-denial.ts";
import {
  ask,
  reachRef,
  Unanswered,
  unansweredReasons,
  type Reach,
} from "./hook-unreachable.ts";
import { unansweredRunLimits } from "./unreachable-entries.ts";

/** A full run limit, as the access check answers it. */
const fullLimit = z.object({
  id: z.string(),
  max: z.number().int().positive(),
  active: z.number().int().nonnegative(),
  across: runLimitScope,
  per: z.string().optional(),
  count: z.enum(runLimitCounts).optional(),
  value: z.string().optional(),
  holder: z
    .object({
      run: z.string().nullable(),
      idle_seconds: z.number().nonnegative(),
      expires_in_seconds: z.number().nonnegative(),
    })
    .optional(),
  missing_value: z.boolean().optional(),
});

const accessReply = z.object({
  agent: z.string().min(1),
  paused: z.boolean(),
  admission_id: z.string().optional(),
  paused_agents: z.array(z.string()).optional(),
  reason: z.string().optional(),
  workspace: z.string(),
  environment: z.string(),
  project_id: z.uuid().nullable(),
  /** The run named by `run`, when a person or a loop guard stopped it. */
  run_stopped: z
    .object({
      at: z.string(),
      reason: z.string().min(1),
      by: z.enum(["person", "guard"]),
      guard: z.string().optional(),
    })
    .nullable()
    .optional(),
  run_limit: fullLimit.nullable().optional(),
  /** A full run limit with `mode: warn`: the call goes ahead, told so. */
  run_limit_warning: fullLimit.nullable().optional(),
  /** With `calls`, unless refused: the limits named there it decided. */
  calls_counted: z.array(z.string()).optional(),
});
/**
 * Which host asks, the environment its run key is read from, and whether
 * the policy has run limits, which need every call's run.
 */
export type AccessHost = {
  host?: string;
  env?: Environment;
  runLimited?: boolean;
  /** The policy's declared keys: how a run's values are read. */
  keys?: Readonly<KeyDeclarations>;
  /** The policy, whose limits per brief field read a dispatch's brief. */
  document?: PolicyDocument;
  /** With entries marked `unreachable: allow`: what goes ahead unanswered. */
  reach?: Reach | null;
  /** The hook only watches: a full run limit is said, never refused. */
  watch?: boolean;
  now?: Date;
};
type AccessReply = z.infer<typeof accessReply>;

const unavailable =
  "Nodrail: fresh agent access status is unavailable, so this connected call is blocked. Restore connectivity to the control plane.";

/** The hook events the control plane keeps a session's heartbeat by. */
const HEARTBEATS = new Set<unknown>([
  ...SESSION_HEARTBEAT_EVENTS,
  "PreToolUse",
  "SubagentStart",
]);

/** A run limit counts runs: a call whose run can't be named isn't let through. */
const unplaced =
  "Nodrail: this policy limits active runs, but this call's run can't be told (it has no session id or working folder, or git didn't answer), so it is blocked.";

/**
 * Where a call is: its run, its session's hash, the heartbeat event and the
 * run's keys declared `share: cloud`, each as `key.<name>`.
 */
type Place = {
  run?: string;
  session?: string;
  event?: string;
  [key: `key.${string}`]: string;
  /** Digests of a dispatch's brief fields that limits count by. */
  [field: `brief.${string}`]: string;
  /** "1" on a call that starts a dispatch a limit counts. */
  dispatch?: "1";
  /** "1" on a SessionStart that resumes the session in a new process. */
  resume?: "1";
} & SharedCallsSent;

export function accessChecks(
  config: RemoteConfig | null | undefined,
  settings: HookConnection | null,
  entry?: string,
  {
    host = "claude-code",
    env = process.env,
    runLimited = false,
    keys = {},
    document,
    reach = null,
    watch = false,
    now,
  }: AccessHost = {},
) {
  return async (
    stdin: string,
    timeoutMs = ACCESS_TIMEOUT_MS,
  ): Promise<{
    caller?: string;
    accessRefusal?: string;
    accessDenial?: HostDenial;
    /** A run limit that only warns is full: said, never refused. */
    accessWarning?: string;
    /** Watched: the full run limit the call goes ahead past. */
    watchedDenial?: WatchedDenial;
    pausedAgents?: string[];
    admission?: { id: string; call: string };
    /**
     * Unanswered, the call goes ahead past these entries marked
     * `unreachable: allow`: present (maybe empty) only then.
     */
    unanswered?: string[];
    /** The control plane may hold a place for this call's limits. */
    mayHold?: true;
  }> => {
    if (!config || settings?.decide !== "cloud") return {};
    const event = parseEvent(stdin) ?? {};
    // The configured entry names the root session; without one it is the
    // session agent, as the local hook names it, which a Team without an
    // entry declares and lets start any member. An unnamed delegate has no
    // declared identity.
    const agent =
      callerCandidate(event) ??
      (event.agent_id ? undefined : (entry ?? SESSION_AGENT));
    const call = callKey(host, event) ?? `${host}:${randomUUID()}`;
    let place: Place;
    let calls: Asked = { limits: [], answer: {} };
    try {
      place = runOf(event, env, keys);
      if (document) {
        const dispatch = dispatchValues(stdin, { document, host });
        if (dispatch.dispatch)
          place = { ...place, ...dispatch.brief, dispatch: "1" };
        const at = now ?? new Date();
        const asked = askedCalls(event, { document, host, env, now: at });
        calls = asked.calls;
        // With a session only: without one the control plane counts nothing.
        if (place.session) place = { ...place, ...asked.sent };
      }
    } catch (error) {
      // The run couldn't be named (git timed out, say): asked without it,
      // the control plane couldn't say it is stopped, so the call is blocked.
      return {
        accessRefusal: `Nodrail: the run for this call couldn't be named (${(error as Error).message}), so whether it is stopped is unknown and this call is blocked.`,
      };
    }
    // A run is counted by its session: without one it can't take a slot.
    if (runLimited && !place.session) return { accessRefusal: unplaced };
    return checkAccess(config, settings, {
      call,
      agent,
      place,
      reach,
      watch,
      calls,
      timeoutMs,
    });
  };
}

/** How long the access check may take, and one that only gives a place back. */
const ACCESS_TIMEOUT_MS = 3_000;
const GIVE_BACK_TIMEOUT_MS = 1_000;

/** The limits a call is asked to be counted under, and what the hook says itself. */
type Asked = { limits: RunLimit[]; answer: RunLimitAnswer };

/**
 * What the access check says of calls, and the limits it asks for. One this
 * machine already refuses (a limit across it is full) asks for none, so no
 * place is taken for a call that won't run.
 */
function askedCalls(
  event: Record<string, unknown>,
  place: {
    document: PolicyDocument;
    host: string;
    env: Environment;
    now: Date;
  },
): { sent: SharedCallsSent & { event?: string }; calls: Asked } {
  const { sent, asked, answer } = sharedCalls(event, place);
  const full = asked.length ? fullOnMachine(event, place) : {};
  const refused = !!(answer.refusal ?? full.refusal);
  return {
    sent: {
      ...sent,
      ...(refused ? { calls: "" } : {}),
      // Its outcome is a sign of life, and counts nothing again.
      ...(sent.ended === "call"
        ? { event: String(event.hook_event_name) }
        : {}),
    },
    calls: {
      limits: refused ? [] : asked,
      answer: full.refusal ? combined([answer, full]) : answer,
    },
  };
}

/**
 * The call's run and session: the run's raw key, as the ledger names it
 * (never pinned from here), so the control plane can say whether the run is
 * stopped; with a session, its hash, so measured usage joins the run and the
 * session is kept among the active runs, and the hook event as its
 * heartbeat. None: the call is in no run; without a session only the run is
 * sent. Throws when the key can't be computed.
 */
function runOf(
  event: Record<string, unknown>,
  env: Environment,
  keys: Readonly<KeyDeclarations>,
): Place {
  const session = nonEmptyText(event.session_id);
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  const run = runKey(cwd, session, env, { pin: false });
  if (!run) return {};
  // Only keys declared `share: cloud` leave the machine.
  const shared = sharedKeys(currentKeys(cwd, run, env, keys), keys);
  const named: Place = { run };
  for (const [name, value] of Object.entries(shared))
    named[`key.${name}`] = value;
  if (!session) return named;
  const name = event.hook_event_name;
  // A subagent's Stop ends no turn; a dispatch's outcome gives its place back.
  const beats =
    typeof name === "string" &&
    (HEARTBEATS.has(name) || dispatchEnd(event) !== null) &&
    !(name === "Stop" && event.agent_id !== undefined);
  return {
    ...named,
    session: sessionRef(session),
    ...(beats ? { event: name } : {}),
    // Resumed in a new process: what the earlier one dispatched is over.
    ...(name === "SessionStart" && event.source === "resume"
      ? { resume: "1" as const }
      : {}),
  };
}

async function checkAccess(
  config: RemoteConfig,
  settings: Extract<HookConnection, { decide: "cloud" }>,
  {
    call,
    agent,
    place,
    reach,
    watch,
    calls,
    timeoutMs,
  }: {
    call: string;
    agent?: string;
    place: Place;
    reach: Reach | null;
    watch: boolean;
    calls: Asked;
    timeoutMs: number;
  },
) {
  const query = new URLSearchParams({
    call,
    policy_digest: settings.policy_digest,
    workspace_revision: settings.workspace_revision,
    ...(agent ? { agent } : {}),
    ...place,
  });
  let response: Response;
  try {
    response = await ask(
      reach,
      (signal) =>
        (config.fetch ?? fetch)(
          `${config.url}/api/v1/runtime/access?${query}`,
          {
            headers: { authorization: `Bearer ${config.token}` },
            cache: "no-store",
            redirect: "error",
            signal,
          },
        ),
      {
        timeoutMs,
        // Giving a place back waits too little to say it can't be reached.
        timeoutOpens: timeoutMs === ACCESS_TIMEOUT_MS,
      },
    );
  } catch (error) {
    // It may have counted the call before its answer was lost.
    const held = calls.limits.length ? { mayHold: true as const } : {};
    if (!(error instanceof Unanswered))
      return { accessRefusal: unavailable, ...held };
    return { ...unanswered(reach, { agent, run: place.run, calls }), ...held };
  }
  try {
    if (!response.ok)
      return { accessRefusal: (await policyRefusal(response)) ?? unavailable };
    const reply = accessReply.parse(await response.json());
    const result = accessResult(reply, settings, {
      call,
      run: place.run ?? null,
      watch,
      calls,
    });
    // A full run limit stops neither the run nor its agent; another
    // project's credential says nothing about either.
    if (reach && agent)
      reach.told(
        reachRef(place.run, agent),
        !reply.run_stopped && !reply.paused && "caller" in result,
      );
    return reply.calls_counted?.length
      ? { ...result, mayHold: true as const }
      : result;
  } catch {
    return {
      accessRefusal: unavailable,
      ...(calls.limits.length ? { mayHold: true as const } : {}),
    };
  }
}

/**
 * A call the control plane didn't answer: blocked, unless the policy marks
 * entries `unreachable: allow`, the run and agent were said to be neither
 * stopped nor paused within the grace, and every run limit that can deny
 * goes ahead unanswered. Its agent is then the one the hook names.
 */
function unanswered(
  reach: Reach | null,
  { agent, run, calls }: { agent?: string; run?: string; calls: Asked },
) {
  // A call in no run leaves no record of going ahead: it never does.
  if (!reach || !agent || !run) return { accessRefusal: unavailable };
  if (!reach.recentlyClear(reachRef(run, agent)))
    return { accessRefusal: unansweredReasons.unconfirmed };
  // What this machine refuses itself, it refuses without an answer too.
  if (calls.answer.refusal) return refusedHere(calls.answer);
  const limits = unansweredRunLimits(
    reach.document,
    calls.limits.map(({ id }) => id),
  );
  if (limits.holding)
    return { accessRefusal: unansweredReasons.runLimit(limits.holding) };
  return { caller: agent, unanswered: limits.allowed };
}

/** A run limit's refusal the hook makes itself. */
const refusedHere = ({ refusal, denial }: RunLimitAnswer) => ({
  accessRefusal: refusal!,
  ...(denial ? { accessDenial: denial } : {}),
});

/** What run limits that only warn say, as the call goes ahead. */
function warningOf(access: AccessReply, here: RunLimitAnswer) {
  const full = access.run_limit_warning
    ? runLimitReason({
        ...access.run_limit_warning,
        mode: "warn",
        connected: true,
      })
    : undefined;
  const said = [full, here.warning].filter(Boolean).join("\n");
  return said ? { accessWarning: said } : {};
}

/** The run limit the control plane found full for the call, and how it says so. */
function fullRunLimit({ run_limit: full }: AccessReply) {
  if (!full) return null;
  const { id, active, max } = full;
  return {
    refusal: runLimitReason({ ...full, connected: true }),
    denial: { kind: "run_limit", id, active, max } as HostDenial,
  };
}

/**
 * Why the call is refused, if it is: a full run limit first, then a pause,
 * then a run limit that can't count it, or is full on this machine (`here`).
 * Watched, a limit holds nothing back, and a pause, which a person decided,
 * still does.
 */
function refusalOf(access: AccessReply, watch: boolean, here: RunLimitAnswer) {
  const full = fullRunLimit(access);
  if (full && !watch)
    return { accessRefusal: full.refusal, accessDenial: full.denial };
  if (!access.paused) {
    const refusal = full?.refusal ?? here.refusal;
    if (!refusal) return {};
    if (!watch) return refusedHere(here);
    return { watchedDenial: pastLimit(refusal, full?.denial ?? here.denial) };
  }
  return {
    pausedAgents: access.paused_agents?.length
      ? access.paused_agents
      : [access.agent],
    accessRefusal: `Nodrail: ${access.reason ?? `access for ${access.agent} is paused.`}`,
  };
}

/** What the reply lets the call do: bound elsewhere, stopped, limited, paused or admitted. */
function accessResult(
  access: AccessReply,
  settings: Extract<HookConnection, { decide: "cloud" }>,
  {
    call,
    run,
    watch,
    calls,
  }: { call: string; run: string | null; watch: boolean; calls: Asked },
) {
  if (
    access.workspace !== settings.workspace ||
    access.environment !== settings.environment ||
    (access.project_id !== null && access.project_id !== settings.project_id)
  )
    return {
      accessRefusal:
        "Nodrail: this credential belongs to a different project or environment. Run nodrail apply.",
    };
  // The control plane's proof that it answered this call, so the denial is
  // recorded in its run, whatever refused it.
  const admission = access.admission_id
    ? { admission: { id: access.admission_id, call } }
    : {};
  // A stopped run is refused first, before a run limit or a paused agent.
  if (access.run_stopped && run)
    return {
      caller: access.agent,
      ...admission,
      accessRefusal: stopRefusal(run, access.run_stopped),
      accessDenial: stopDenial(access.run_stopped),
    };
  // Refused for another reason, nothing was counted, and nothing needs be.
  const here =
    access.run_limit || access.paused
      ? calls.answer
      : combined([
          calls.answer,
          notCounted(calls.limits, access.calls_counted),
        ]);
  return {
    caller: access.agent,
    ...admission,
    ...warningOf(access, here),
    ...refusalOf(access, watch, here),
  };
}

/**
 * Tells the control plane a dispatch or call it counted has ended, so its
 * place is free now: at its outcome, or, denied here after the control
 * plane admitted it, as a call that failed. Only a policy that counts
 * dispatches or calls has any; never blocks the call. A denied call's
 * place is given back only if it may have one (`held`).
 */
export async function endDispatch(
  stdin: string,
  input: {
    document: PolicyDocument;
    access: (stdin: string, timeoutMs?: number) => Promise<unknown>;
    host: string;
    now: Date;
    denied?: { held: boolean };
  },
) {
  const dispatches = runLimitsOf(input.document).some(
    (limit) => limitCount(limit) === "dispatches" && countedByServer(limit),
  );
  if (!dispatches && !sharedCallLimits(input.document).length) return;
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  if (!event) return;
  const ended =
    input.denied && event.hook_event_name === "PreToolUse"
      ? { ...event, hook_event_name: "PostToolUseFailure" }
      : event;
  const over =
    (dispatches && dispatchEnd(ended)) ||
    (input.denied?.held !== false &&
      sharedCalls(ended, input).sent.ended === "call");
  if (!over) return;
  try {
    await input.access(
      JSON.stringify(ended),
      // A denied call waits for this: only as long as it is worth.
      input.denied ? GIVE_BACK_TIMEOUT_MS : undefined,
    );
  } catch {
    // Not given back now, its place ends with its turn or its lease.
  }
}
