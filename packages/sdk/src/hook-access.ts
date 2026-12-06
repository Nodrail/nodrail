import { randomUUID } from "node:crypto";
import { z } from "zod";
import { nonEmptyText } from "./actions.ts";
import {
  runLimitReason,
  runLimitScope,
  SESSION_HEARTBEAT_EVENTS,
} from "./coordination-rules.ts";
import { callKey } from "./decision-report.ts";
import { callerCandidate } from "./hook-caller.ts";
import { isDispatchCall } from "./grouped-dispatch.ts";
import type { RemoteConfig } from "./evidence-remote.ts";
import type { HookConnection } from "./hook-connection.ts";
import { policyRefusal } from "./hook-policy-error.ts";
import { parseEvent } from "./local-hook.ts";
import { runKey, type Environment } from "./run-key.ts";
import { currentKeys } from "./hook-keys.ts";
import { sharedKeys, type KeyDeclarations } from "./keys.ts";
import { sessionRef } from "./session-ref.ts";
import { stopRefusal } from "./run-stop.ts";
import { stopDenial, type HostDenial } from "./host-denial.ts";

/** A full run limit, as the access check answers it. */
const fullLimit = z.object({
  id: z.string(),
  max: z.number().int().positive(),
  active: z.number().int().nonnegative(),
  across: runLimitScope,
  key: z.string().optional(),
  holder: z
    .object({
      run: z.string().nullable(),
      idle_seconds: z.number().nonnegative(),
      expires_in_seconds: z.number().nonnegative(),
    })
    .optional(),
  missing_key: z.boolean().optional(),
  unsupported_group_by: z.string().optional(),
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
  /** "1" on a call that starts a subagent, the one call grouped limits count. */
  dispatch?: "1";
};

export function accessChecks(
  config: RemoteConfig | null | undefined,
  settings: HookConnection | null,
  entry?: string,
  {
    host = "claude-code",
    env = process.env,
    runLimited = false,
    keys = {},
  }: AccessHost = {},
) {
  return async (
    stdin: string,
  ): Promise<{
    caller?: string;
    accessRefusal?: string;
    accessDenial?: HostDenial;
    /** A run limit that only warns is full: said, never refused. */
    accessWarning?: string;
    pausedAgents?: string[];
    admission?: { id: string; call: string };
  }> => {
    if (!config || settings?.decide !== "cloud") return {};
    const event = parseEvent(stdin) ?? {};
    // The configured entry names the root session. An unnamed delegate has no declared identity.
    const agent =
      callerCandidate(event) ?? (event.agent_id ? undefined : entry);
    const call = callKey(host, event) ?? `${host}:${randomUUID()}`;
    let place: Place;
    try {
      place = runOf(event, env, keys);
    } catch (error) {
      // The run couldn't be named (git timed out, say): asked without it,
      // the control plane couldn't say it is stopped, so the call is blocked.
      return {
        accessRefusal: `Nodrail: the run for this call couldn't be named (${(error as Error).message}), so whether it is stopped is unknown and this call is blocked.`,
      };
    }
    // A run is counted by its session: without one it can't take a slot.
    if (runLimited && !place.session) return { accessRefusal: unplaced };
    return checkAccess(config, settings, { call, agent, place });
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
  event: {
    session_id?: unknown;
    cwd?: unknown;
    hook_event_name?: unknown;
    tool_name?: unknown;
  },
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
  return {
    ...named,
    session: sessionRef(session),
    ...(typeof name === "string" && HEARTBEATS.has(name)
      ? { event: name }
      : {}),
    ...(name === "PreToolUse" && isDispatchCall(event)
      ? { dispatch: "1" as const }
      : {}),
  };
}

async function checkAccess(
  config: RemoteConfig,
  settings: Extract<HookConnection, { decide: "cloud" }>,
  { call, agent, place }: { call: string; agent?: string; place: Place },
) {
  const query = new URLSearchParams({
    call,
    policy_digest: settings.policy_digest,
    workspace_revision: settings.workspace_revision,
    ...(agent ? { agent } : {}),
    ...place,
  });
  try {
    const response = await (config.fetch ?? fetch)(
      `${config.url}/api/v1/runtime/access?${query}`,
      {
        headers: { authorization: `Bearer ${config.token}` },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(3_000),
      },
    );
    if (!response.ok)
      return { accessRefusal: (await policyRefusal(response)) ?? unavailable };
    return accessResult(accessReply.parse(await response.json()), settings, {
      call,
      run: place.run ?? null,
    });
  } catch {
    return { accessRefusal: unavailable };
  }
}

/** What a full run limit that only warns says, as the call goes ahead. */
const warningOf = (access: AccessReply) =>
  access.run_limit_warning
    ? {
        accessWarning: runLimitReason({
          ...access.run_limit_warning,
          mode: "warn",
          connected: true,
        }),
      }
    : {};

/** Why the call is refused, if it is: a full run limit first, then a pause. */
function refusalOf(access: AccessReply) {
  if (access.run_limit) {
    const { id, active, max } = access.run_limit;
    return {
      accessRefusal: runLimitReason({ ...access.run_limit, connected: true }),
      accessDenial: { kind: "run_limit", id, active, max } as HostDenial,
    };
  }
  if (!access.paused) return {};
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
  { call, run }: { call: string; run: string | null },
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
  return {
    caller: access.agent,
    ...admission,
    ...warningOf(access),
    ...refusalOf(access),
  };
}
