import "server-only";
import type { EntityManager } from "typeorm";
import {
  compileEventNotification,
  eventData,
  keysRead,
  type EventFacts,
  type EventType,
} from "@/contracts/v1/shapes-engine";
import {
  webhookNotificationInput,
  type WebhookNotificationInput,
} from "@/contracts/v1/webhooks";

/**
 * The control plane's own events, out through webhooks (J4). A producer
 * calls `enqueueEvent` in the transaction that records the event, so an
 * event and its deliveries commit together or not at all; sending happens
 * later (`deliverSoon`, the scheduler) and can never affect it.
 *
 * Which notifications apply: every project's intended revision in the
 * event's environment, each notification on this event whose `where`
 * holds. Each is compiled again here with the engine, never trusted as
 * sent. Its data is the picked fields only. A webhook name with no live
 * endpoint sends nothing: an admin adds the endpoint, and later events go.
 */

type Scope = { manager: EntityManager; workspaceId: string };

/** What a producer saw. `dedupe` names this event once, whoever repeats it. */
export type ObservedEvent = {
  type: EventType;
  environmentId: string;
  dedupe: string;
  facts: EventFacts;
};

/** A payload stays well inside the outbox's 4 KiB. */
const PAYLOAD_LIMIT = 3500;
const CUT = 100;

function fitted(payload: Record<string, unknown>) {
  if (JSON.stringify(payload).length <= PAYLOAD_LIMIT) return payload;
  const cut = (value: unknown): unknown =>
    typeof value === "string"
      ? value.slice(0, CUT)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, cut(item)]),
          )
        : value;
  return cut(payload) as Record<string, unknown>;
}

/** The project whose published revision declared a notification. */
type Project = { id: string; name: string };

/**
 * The notifications declared on this event in the environment, as checked
 * here, each with the project that published it: two projects may each
 * declare one of the same name, and each sends.
 */
async function declared(scope: Scope, event: ObservedEvent) {
  const rows: { id: string; name: string; notifications: unknown[] }[] =
    await scope.manager.query(
      `SELECT project_id AS id, project AS name, notifications
       FROM nodrail.intended_revisions
       WHERE workspace_id = $1 AND environment_id = $2
         AND jsonb_array_length(notifications) > 0
       ORDER BY project_id`,
      [scope.workspaceId, event.environmentId],
    );
  return rows.flatMap(({ id, name, notifications }) =>
    notifications
      .map((note) => webhookNotificationInput.safeParse(note))
      .flatMap((parsed) => (parsed.success ? [parsed.data] : []))
      .filter((note) => note.event === event.type)
      .map((note) => ({ note, project: { id, name } as Project })),
  );
}

/** The run's shared keys, when a notification reads them. */
async function runKeys(scope: Scope, event: ObservedEvent) {
  const run = event.facts.run;
  if (typeof run !== "string") return undefined;
  const [row]: { keys: Record<string, string> }[] = await scope.manager.query(
    `SELECT keys FROM nodrail.runs
     WHERE workspace_id = $1 AND environment_id = $2 AND key = $3
     ORDER BY last_activity_at DESC LIMIT 1`,
    [scope.workspaceId, event.environmentId, run],
  );
  return row?.keys;
}

async function liveEndpoint(scope: Scope, name: string) {
  const [row]: { id: string }[] = await scope.manager.query(
    `SELECT id FROM nodrail.webhook_endpoints
     WHERE workspace_id = $1 AND name = $2 AND deleted_at IS NULL`,
    [scope.workspaceId, name],
  );
  return row?.id ?? null;
}

/** The workspace's and environment's slugs, as a receiver reads them. */
export async function placeSlugs(scope: Scope, environmentId: string | null) {
  const [row]: { workspace: string; environment: string | null }[] =
    await scope.manager.query(
      `SELECT w.slug AS workspace, e.slug AS environment
       FROM nodrail.workspaces w
       LEFT JOIN nodrail.environments e
         ON e.workspace_id = w.id AND e.id = $2::uuid
       WHERE w.id = $1`,
      [scope.workspaceId, environmentId],
    );
  return {
    workspace: row?.workspace ?? "",
    environment: row?.environment ?? null,
  };
}

function matching(note: WebhookNotificationInput, facts: EventFacts) {
  const conditions = compileEventNotification(
    note,
    keysRead(note),
    [],
    () => undefined,
  );
  return conditions && eventData(note, conditions, facts);
}

const queuedIn = new WeakSet<EntityManager>();

/**
 * Whether a producer queued a delivery in this transaction (a request's
 * context, or one derived from it), so the route can send it once the
 * transaction has committed.
 */
export const webhooksQueued = ({ manager }: { manager: EntityManager }) =>
  queuedIn.has(manager);

/** Queues one delivery per matching notification; how many it queued. */
export async function enqueueEvent(scope: Scope, event: ObservedEvent) {
  const notes = await declared(scope, event);
  if (!notes.length) return 0;
  const keys = notes.some(({ note }) => keysRead(note).length)
    ? await runKeys(scope, event)
    : undefined;
  const facts = keys ? { ...event.facts, keys } : event.facts;
  let queued = 0;
  let place: Awaited<ReturnType<typeof placeSlugs>> | undefined;
  for (const { note, project } of notes) {
    const data = matching(note, facts);
    if (!data) continue;
    const endpointId = await liveEndpoint(scope, note.webhook);
    if (!endpointId) continue;
    place ??= await placeSlugs(scope, event.environmentId);
    const inserted: unknown[] = await scope.manager.query(
      `INSERT INTO nodrail.notification_outbox
         (workspace_id, kind, channel, endpoint_id, payload_safe, dedupe_key)
       VALUES ($1, $2, 'webhook', $3, $4::jsonb, $5)
       ON CONFLICT (workspace_id, dedupe_key) DO NOTHING
       RETURNING id`,
      [
        scope.workspaceId,
        event.type,
        endpointId,
        JSON.stringify(
          fitted({ ...place, project, notification: note.name, data }),
        ),
        // The event once per environment, project, notification and endpoint.
        [
          event.type,
          event.environmentId,
          event.dedupe,
          project.id,
          note.name,
          endpointId,
        ].join(":"),
      ],
    );
    queued += inserted.length;
  }
  if (queued) queuedIn.add(scope.manager);
  return queued;
}

/**
 * A gate or budget holds every call it denies; its event is told once per
 * run, gate or budget and five minutes of the holds' own time, not once
 * per call.
 */
export const holdBucket = (at = Date.now()) => Math.floor(at / 300_000);

/**
 * A hold older than this when it reaches the server (a host's late upload
 * of what it decided offline) is recorded as usual but sends no event: a
 * receiver acts on what holds now, not on what held an hour ago.
 */
export const HOLD_EVENT_WINDOW_MS = 60 * 60_000;

/**
 * A gate held a call (`gate.held`) or a budget did (`budget.reached`), by
 * its name in the policy, for this agent and run.
 */
export async function holdEvent(
  scope: Scope & { environmentId: string },
  hold: { kind: "gate" | "budget"; name: string },
  {
    agent,
    run,
    at = Date.now(),
  }: { agent: string; run: string | null | undefined; at?: number },
) {
  if (Date.now() - at > HOLD_EVENT_WINDOW_MS) return 0;
  const type = hold.kind === "gate" ? "gate.held" : "budget.reached";
  return enqueueEvent(scope, {
    type,
    environmentId: scope.environmentId,
    dedupe: `${run ?? `agent:${agent}`}:${hold.name}:${holdBucket(at)}`,
    facts: {
      [hold.kind]: hold.name,
      agent,
      ...(run ? { run } : {}),
    },
  });
}

/** A person or a loop guard stopped a run: `run.stopped`, once per stop. */
export async function runStoppedEvent(
  scope: Scope,
  stop: {
    environmentId: string;
    runId: string;
    by: "person" | "guard";
    guard?: string;
    reason: string;
  },
) {
  const [run]: { key: string; agent: string | null; stopped_at: Date }[] =
    await scope.manager.query(
      `SELECT r.key, a.external_key AS agent, r.stopped_at
       FROM nodrail.runs r
       LEFT JOIN nodrail.installations i
         ON i.workspace_id = r.workspace_id AND i.id = r.installation_id
       LEFT JOIN nodrail.agents a
         ON a.workspace_id = i.workspace_id AND a.id = i.agent_id
       WHERE r.workspace_id = $1 AND r.id = $2`,
      [scope.workspaceId, stop.runId],
    );
  if (!run?.stopped_at) return 0;
  return enqueueEvent(scope, {
    type: "run.stopped",
    environmentId: stop.environmentId,
    dedupe: `${stop.runId}:${run.stopped_at.getTime()}`,
    facts: {
      run: run.key,
      by: stop.by,
      ...(stop.guard ? { guard: stop.guard } : {}),
      ...(stop.reason ? { reason: stop.reason } : {}),
      ...(run.agent ? { agent: run.agent } : {}),
    },
  });
}
