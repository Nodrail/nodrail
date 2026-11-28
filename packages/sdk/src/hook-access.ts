import { randomUUID } from "node:crypto";
import { z } from "zod";
import { nonEmptyText } from "./actions.ts";
import { callKey } from "./decision-report.ts";
import { callerCandidate } from "./hook-caller.ts";
import type { RemoteConfig } from "./evidence-remote.ts";
import type { HookConnection } from "./hook-connection.ts";
import { policyRefusal } from "./hook-policy-error.ts";
import { parseEvent } from "./local-hook.ts";
import { runKey, type Environment } from "./run-key.ts";
import { sessionRef } from "./session-ref.ts";
import { stopRefusal } from "./run-stop.ts";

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
});
/** The host whose calls are checked, and the environment its runs are named in. */
type AccessHost = { host?: string; env?: Environment };
type AccessReply = z.infer<typeof accessReply>;

const unavailable =
  "Nodrail: fresh agent access status is unavailable, so this connected call is blocked. Restore connectivity to the control plane.";

export function accessChecks(
  config: RemoteConfig | null | undefined,
  settings: HookConnection | null,
  entry?: string,
  { host = "claude-code", env = process.env }: AccessHost = {},
) {
  return async (
    stdin: string,
  ): Promise<{
    caller?: string;
    accessRefusal?: string;
    pausedAgents?: string[];
    admission?: { id: string; call: string };
  }> => {
    if (!config || settings?.decide !== "cloud") return {};
    const event = parseEvent(stdin) ?? {};
    // The configured entry names the root session. An unnamed delegate has no declared identity.
    const agent =
      callerCandidate(event) ?? (event.agent_id ? undefined : entry);
    const call = callKey(host, event) ?? `${host}:${randomUUID()}`;
    let joined: { run?: string; session?: string };
    try {
      joined = runOf(event, env);
    } catch (error) {
      // The run couldn't be named (git timed out, say): asked without it,
      // the control plane couldn't say it is stopped, so the call is blocked.
      return {
        accessRefusal: `Nodrail: the run for this call couldn't be named (${(error as Error).message}), so whether it is stopped is unknown and this call is blocked.`,
      };
    }
    return checkAccess(config, settings, { call, agent, ...joined });
  };
}

/**
 * The call's run and session: the run's raw key, as the ledger names it
 * (never pinned from here), so the control plane can say whether the run is
 * stopped, and with a session its hash, so measured usage joins the run.
 * None: the call is in no run; without a session only the run is sent.
 * Throws when the key can't be computed.
 */
function runOf(
  event: { session_id?: unknown; cwd?: unknown },
  env: Environment,
): { run?: string; session?: string } {
  const session = nonEmptyText(event.session_id);
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  const run = runKey(cwd, session, env, { pin: false });
  if (!run) return {};
  return session ? { run, session: sessionRef(session) } : { run };
}

async function checkAccess(
  config: RemoteConfig,
  settings: Extract<HookConnection, { decide: "cloud" }>,
  {
    call,
    agent,
    ...joined
  }: { call: string; agent?: string; run?: string; session?: string },
) {
  const query = new URLSearchParams({
    call,
    policy_digest: settings.policy_digest,
    workspace_revision: settings.workspace_revision,
    ...(agent ? { agent } : {}),
    ...joined,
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
      run: joined.run ?? null,
    });
  } catch {
    return { accessRefusal: unavailable };
  }
}

/** What the reply lets the call do: bound elsewhere, stopped, paused or admitted. */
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
  // A stopped run is refused first, before a paused agent.
  if (access.run_stopped && run)
    return {
      caller: access.agent,
      accessRefusal: stopRefusal(run, access.run_stopped),
    };
  return {
    caller: access.agent,
    ...(access.admission_id
      ? { admission: { id: access.admission_id, call } }
      : {}),
    ...(access.paused
      ? {
          pausedAgents: access.paused_agents?.length
            ? access.paused_agents
            : [access.agent],
          accessRefusal: `Nodrail: ${access.reason ?? `access for ${access.agent} is paused.`}`,
        }
      : {}),
  };
}
