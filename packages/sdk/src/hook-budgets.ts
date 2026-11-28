import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { nonEmptyText } from "./actions.ts";
import type { RemoteConfig } from "./evidence-remote.ts";
import { runKey } from "./ledger.ts";
import { sessionRef } from "./session-ref.ts";
import {
  UNKNOWN_STANDING,
  leverModel,
  standingRefusal,
  telemetryStanding,
  unconnectedReason,
  type TelemetryStanding,
} from "./telemetry-budget.ts";
import type { SharedBudgetClaim } from "./budget-claims.ts";
import { z } from "zod";
import {
  admissionAmount,
  type BudgetAuthority,
  type LimitState,
} from "./budget-ledger.ts";
import { callKey } from "./decision-report.ts";
import type { DecisionTarget } from "./decision-destination.ts";
import {
  judgeToolCall,
  parseEvent,
  type LocalHookOptions,
} from "./local-hook.ts";
import { readingFields } from "./outcome-readings.ts";
import { BUDGET_LABELS, limitsOf, telemetryBudgetsOf } from "./policies.ts";
import { runPlacement, stepOf } from "./run-hook.ts";
import type { Environment } from "./run-key.ts";

const response = z.object({
  expires_at: z.iso.datetime({ offset: true }).nullable(),
  reason: z.string().optional(),
  limits: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      label: z.enum(Object.keys(BUDGET_LABELS) as [keyof typeof BUDGET_LABELS]),
      unit: z.string(),
      limit: z.number(),
      used: z.number(),
      reserved: z.number(),
      unknown: z.number(),
      unread: z.number(),
      amount: z.number().nullable(),
      state: z.enum(["ok", "over", "unknown", "no_run"]),
      effect: z.literal("deny"),
      resets: z.string().nullable(),
    }),
  ),
});

const startReply = z.object({
  claim_id: z.uuid().nullable(),
  expires_at: response.shape.expires_at,
  started_at: response.shape.expires_at,
});

type RemoteOptions = {
  destination: DecisionTarget;
  env: Environment;
  policyDigest: string | null;
  onClaim?: (claim: SharedBudgetClaim) => void;
};

function unavailable(reason: string): BudgetAuthority {
  return {
    shared: (_budget, _call, state) => ({
      ...state,
      state: "unavailable",
      reason,
    }),
  };
}

function fromReply(
  reply: z.infer<typeof response>,
  ids: Set<string>,
): BudgetAuthority {
  if (reply.reason) return unavailable(reply.reason);
  const byId = new Map(reply.limits.map((limit) => [limit.id, limit]));
  if ([...ids].some((id) => !byId.has(id)))
    return unavailable(
      "The control plane did not confirm every shared budget.",
    );
  const blocking = reply.limits.find((limit) => limit.state !== "ok");
  if (!blocking && !reply.expires_at)
    return unavailable("The control plane did not grant a budget lease.");
  return {
    shared: (budget, _call, fallback): LimitState => {
      if (
        !blocking &&
        reply.expires_at &&
        Date.parse(reply.expires_at) > Date.now()
      )
        return byId.get(budget.id) ?? { ...fallback, state: "unavailable" };
      // When admission is atomic a refused budget also blocks other views of the call.
      return (
        blocking ?? {
          ...fallback,
          state: "unavailable",
          reason: "The shared budget lease expired.",
        }
      );
    },
  };
}

function requirements(
  stdin: string,
  options: LocalHookOptions,
  run: LocalHookOptions["run"],
) {
  const calls = new Map<string, { tool: string; operation: string }>();
  const ids = new Set<string>();
  const amounts: [string, number][] = [];
  judgeToolCall(stdin, {
    ...options,
    run,
    observe: null,
    budgets: {
      shared: (budget, call, fallback) => {
        const { tool, operation } = call;
        calls.set(`${tool}.${operation}`, { tool, operation });
        ids.add(budget.id);
        const amount = admissionAmount(budget, call);
        if (
          budget.measure.kind === "sum" &&
          budget.source === "admission" &&
          amount !== null
        )
          amounts.push([budget.id, amount]);
        return fallback;
      },
    },
  });
  return { calls, ids, amounts };
}

function budgetRequest(
  config: RemoteOptions,
  path: "reserve" | "start",
  body: object,
  send: typeof fetch,
) {
  const { url, credential } = config.destination;
  return send(`${url}/api/v1/runtime/budgets/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${credential}`,
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(500),
  });
}

async function authorityFor(
  {
    stdin,
    event,
    options,
  }: {
    stdin: string;
    event: Record<string, unknown>;
    options: LocalHookOptions;
  },
  config: RemoteOptions,
  send: typeof fetch,
): Promise<BudgetAuthority> {
  const { run } = runPlacement(event, config.env);
  const step = run ? stepOf(event, options) : null;
  const { calls, ids, amounts } = requirements(
    stdin,
    options,
    run ? { run, step, events: [] } : null,
  );
  if (!ids.size) return "local";
  const key = callKey(options.keyHost ?? options.host ?? "claude-code", event);
  if (!key || !config.policyDigest)
    return unavailable(
      "The host could not identify this call or its policy revision.",
    );

  const answer = await budgetRequest(
    config,
    "reserve",
    {
      call_fingerprint: key,
      policy_digest: config.policyDigest,
      agent: options.caller,
      calls: [...calls.values()],
      budget_ids: [...ids],
      ...(amounts.length ? { amounts: Object.fromEntries(amounts) } : {}),
      ...(run ? { run: { key: run, step: step ?? undefined } } : {}),
    },
    send,
  );
  if (!answer.ok) throw new Error("Reservation failed");
  const reply = response.parse(await answer.json());
  if (!canStart(reply, ids)) return fromReply(reply, ids);
  const claim = await startLease(
    { ...config, policyDigest: config.policyDigest, agent: options.caller },
    key,
    reply.expires_at,
    send,
  );
  if (!claim)
    return unavailable("The shared budget execution claim was refused.");
  const readings = readingFields(
    limitsOf(options.document).filter(({ id }) => ids.has(id)),
  );
  config.onClaim?.({ ...claim, readings });
  return fromReply(reply, ids);
}

function canStart(
  reply: z.infer<typeof response>,
  ids: Set<string>,
): reply is z.infer<typeof response> & { expires_at: string } {
  return (
    !reply.reason &&
    !!reply.expires_at &&
    Date.parse(reply.expires_at) > Date.now() &&
    reply.limits.every(({ state }) => state === "ok") &&
    [...ids].every((id) => reply.limits.some((limit) => limit.id === id))
  );
}

async function startLease(
  config: RemoteOptions & { policyDigest: string; agent?: string },
  key: string,
  deadline: string,
  send: typeof fetch,
): Promise<SharedBudgetClaim | null> {
  const claimId = randomUUID();
  const sentAt = Date.now();
  const sentTick = performance.now();
  const start = await budgetRequest(
    config,
    "start",
    {
      call_fingerprint: key,
      policy_digest: config.policyDigest,
      claim_id: claimId,
      agent: config.agent,
    },
    send,
  );
  if (!start.ok) throw new Error("Start failed");
  const ack = startReply.parse(await start.json());
  if (ack.claim_id !== claimId || !ack.expires_at || !ack.started_at)
    return null;

  const expiresAt = Math.min(Date.parse(deadline), Date.parse(ack.expires_at));
  const remaining = expiresAt - Date.parse(ack.started_at);
  return {
    key,
    policyDigest: config.policyDigest,
    expiresAt: Math.min(expiresAt, sentAt + remaining),
    expiresTick: sentTick + remaining,
  };
}

/**
 * Find the call's shared limits using the same descriptions and contract
 * values as the evaluator, including a shell call's file-read views. Make
 * bounded reservation and start requests before the decision takes the run lock.
 */
export async function hookBudgetAuthority(
  stdin: string,
  options: LocalHookOptions,
  config: RemoteOptions,
  send: typeof fetch = fetch,
): Promise<BudgetAuthority> {
  if (
    !limitsOf(options.document).some(({ across }) => across === "environment")
  )
    return "local";
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  if (event?.hook_event_name !== "PreToolUse") return "local";

  return authorityFor({ stdin, event, options }, config, send).catch(() =>
    unavailable("The control plane could not confirm the reservation."),
  );
}

// Telemetry budgets (document version 5): the control plane counts them
// from the agents' own usage telemetry, so the hook asks where they stand
// before a session, a subagent or a call starts, and denies further work
// once one is used up. Telemetry is about a minute behind, so an answer is
// reused for STANDING_REUSE_MS per run, in this process's memory only.

/** How long one run's standing is reused by this hook process. */
export const STANDING_REUSE_MS = 10_000;
/** The standing request's deadline, like the access check's. */
const STANDING_TIMEOUT_MS = 3_000;

const answered = new Map<string, { at: number; reply: TelemetryStanding }>();

/** Forgets every standing this process was told (tests start afresh). */
export const forgetStandings = () => answered.clear();

/** Where the hook asks: a project connected to decide in the control plane. */
export type StandingTarget = Pick<RemoteConfig, "url" | "token" | "fetch">;

const STARTS = new Set(["PreToolUse", "SubagentStart", "SessionStart"]);

/** Whether the event starts a subagent: an Agent or Task call, or SubagentStart. */
function startsSubagent(event: Record<string, unknown>) {
  if (event.hook_event_name === "SubagentStart") return true;
  return (
    event.hook_event_name === "PreToolUse" &&
    SUBAGENT_TOOLS.has(nonEmptyText(event.tool_name) ?? "")
  );
}
const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);

/** A subagent type that can name a file in `.claude/agents`, and nothing else. */
const AGENT_FILE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** The `model` of a subagent definition's frontmatter, read locally. */
function frontmatterModel(root: string, type: string) {
  if (!AGENT_FILE.test(type)) return null;
  let text: string;
  try {
    text = readFileSync(join(root, ".claude", "agents", `${type}.md`), "utf8");
  } catch {
    return null;
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return null;
  try {
    const front = parseYaml(match[1]!) as { model?: unknown } | null;
    return typeof front?.model === "string" ? front.model : null;
  } catch {
    return null;
  }
}

/**
 * The model a subagent being started declares: the Agent call's
 * `tool_input.model`, else the `model` frontmatter of its definition in
 * `.claude/agents/<subagent_type>.md`. `inherit` or none matches no lever.
 */
export function declaredModel(
  event: Record<string, unknown>,
  env: Environment = process.env,
): string | null {
  if (!startsSubagent(event)) return null;
  const input =
    typeof event.tool_input === "object" && event.tool_input !== null
      ? (event.tool_input as Record<string, unknown>)
      : {};
  const type =
    nonEmptyText(input.subagent_type) ?? nonEmptyText(event.agent_type);
  const root =
    nonEmptyText(env.CLAUDE_PROJECT_DIR) ??
    nonEmptyText(event.cwd) ??
    process.cwd();
  const model =
    nonEmptyText(input.model) ?? (type ? frontmatterModel(root, type) : null);
  return leverModel(model);
}

async function askStanding(
  target: StandingTarget,
  query: { run: string | null; session: string | null; model: string | null },
): Promise<TelemetryStanding> {
  const key = `${query.run ?? ""}\n${query.model ?? ""}`;
  const known = answered.get(key);
  if (known && Date.now() - known.at < STANDING_REUSE_MS) return known.reply;
  const params = new URLSearchParams(
    Object.entries(query).filter(
      (entry): entry is [string, string] => entry[1] !== null,
    ),
  );
  const response = await (target.fetch ?? fetch)(
    `${target.url}/api/v1/runtime/budgets/standing?${params}`,
    {
      headers: { authorization: `Bearer ${target.token}` },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(STANDING_TIMEOUT_MS),
    },
  );
  if (!response.ok) throw new Error("Standing failed");
  const reply = telemetryStanding.parse(await response.json());
  answered.set(key, { at: Date.now(), reply });
  return reply;
}

/** The run and session the event belongs to, as the access check names them. */
function placeOf(event: Record<string, unknown>, env: Environment) {
  const session = nonEmptyText(event.session_id);
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  return {
    run: session ? runKey(cwd, session, env, { pin: false }) : null,
    session: session ? sessionRef(session) : null,
  };
}

/**
 * Why the work this event starts is denied by a telemetry budget, or null.
 * Asked only when the policy has telemetry budgets, on SessionStart,
 * SubagentStart and PreToolUse. Without a control plane to count them, every
 * call they cover is denied; when it can't say where they stand, too.
 */
export async function telemetryRefusal(
  stdin: string,
  options: Pick<LocalHookOptions, "document">,
  {
    target,
    env = process.env,
  }: { target: StandingTarget | null; env?: Environment },
): Promise<string | null> {
  const budgets = telemetryBudgetsOf(options.document);
  if (!budgets.length) return null;
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  if (!event || !STARTS.has(String(event.hook_event_name))) return null;
  if (!target) return unconnectedReason(budgets[0]!.id);
  try {
    const model = declaredModel(event, env);
    const standing = await askStanding(target, {
      ...placeOf(event, env),
      model,
    });
    return standingRefusal(standing, { model });
  } catch {
    return UNKNOWN_STANDING;
  }
}

/**
 * What a session or subagent start is told: neither can be refused, so a
 * budget already used up is said to the agent, and its calls are denied.
 */
export function startNotice(stdin: string, refusal: string | null) {
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  const name = event?.hook_event_name;
  if (!refusal || (name !== "SessionStart" && name !== "SubagentStart"))
    return null;
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: name, additionalContext: refusal },
  });
}
