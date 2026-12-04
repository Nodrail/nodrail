import "server-only";
import { MAX_USAGE_POINTS_PER_EXPORT } from "@/contracts/v1/telemetry";
import { AppError } from "@/server/db/context";
import type { TelemetryWriter, UsagePlace } from "@/server/http/telemetry-auth";
import type { Allowed, UsageRow } from "./allowlist";

/**
 * Keeping measured usage. Each row once, by its point key:
 *
 * - a delta point covers its own window, so a re-sent export adds nothing;
 * - a cumulative point holds the total since its start, so a later point of
 *   the same series and start replaces it, and an earlier one changes
 *   nothing; a restarted process has a new start, so a row of its own;
 *   `grew_at` moves to the later point's end only when its total rose, so
 *   re-exporting an unchanged total isn't read as new spend (idle.ts);
 * - an event is one API request, kept once by its request, with its cost
 *   estimated when it says none (cost_source 'estimated', see prices.ts).
 *
 * The run a session worked in is filled in from `run_sessions` when it is
 * already known, and later by `noteSession` when it isn't.
 */

/** Rows kept (each measure of a point is one) and points rejected. */
export type UsageIngest = { kept: number; rejected: number };

/** The rows of one statement: one per key, the latest cumulative total. */
function unique(rows: (UsageRow & { place: UsagePlace })[]) {
  const byKey = new Map<string, UsageRow & { place: UsagePlace }>();
  for (const row of rows) {
    const had = byKey.get(row.pointKey);
    if (
      !had ||
      (row.temporality === "cumulative" && row.windowEnd > had.windowEnd)
    )
      byKey.set(row.pointKey, row);
  }
  return [...byKey.values()];
}

const asRecord = (row: UsageRow & { place: UsagePlace }) => ({
  environment_id: row.place.environmentId,
  installation_id: row.place.installationId,
  agent_id: row.place.agentId,
  user_id: row.place.userId,
  project_id: row.place.projectId,
  session_ref: row.sessionRef,
  host: row.host,
  signal: row.signal,
  source: row.source,
  model: row.model,
  agent_scope: row.agentScope,
  agent_name: row.agentName,
  token_type: row.tokenType,
  tokens: row.tokens,
  cost_usd: row.costUsd,
  cost_source: row.costSource,
  temporality: row.temporality,
  window_start: row.windowStart.toISOString(),
  window_end: row.windowEnd.toISOString(),
  point_key: row.pointKey,
});

const columns = `environment_id, installation_id, agent_id, user_id, project_id,
  session_ref, run_ref, host, signal, source, model, agent_scope, agent_name,
  token_type, tokens, cost_usd, cost_source, temporality, window_start,
  window_end, grew_at, point_key`;

const recordset = `jsonb_to_recordset($2::jsonb) AS p(
  environment_id uuid, installation_id uuid, agent_id uuid, user_id uuid,
  project_id uuid, session_ref text, host text, signal text, source text,
  model text, agent_scope text, agent_name text, token_type text,
  tokens bigint, cost_usd numeric, cost_source text, temporality text,
  window_start timestamptz,
  window_end timestamptz, point_key text)`;

/** The session's run, when one was already noted for it. */
const knownRun = `(SELECT s.run_ref FROM nodrail.run_sessions s
  WHERE s.workspace_id = $1 AND s.environment_id = p.environment_id
    AND s.session_ref = p.session_ref
  ORDER BY s.last_seen_at DESC LIMIT 1)`;

async function insert(
  writer: TelemetryWriter,
  rows: (UsageRow & { place: UsagePlace })[],
  cumulative: boolean,
) {
  if (rows.length === 0) return;
  await writer.manager.query(
    `INSERT INTO nodrail.usage_points AS u (workspace_id, ${columns})
     SELECT $1, p.environment_id, p.installation_id, p.agent_id, p.user_id,
            p.project_id, p.session_ref, ${knownRun}, p.host, p.signal,
            p.source, p.model, p.agent_scope, p.agent_name, p.token_type,
            p.tokens, p.cost_usd, p.cost_source, p.temporality, p.window_start,
            p.window_end, p.window_end, p.point_key
     FROM ${recordset}
     ${
       cumulative
         ? `ON CONFLICT ON CONSTRAINT usage_points_once DO UPDATE
            SET tokens = EXCLUDED.tokens, cost_usd = EXCLUDED.cost_usd,
                window_end = EXCLUDED.window_end,
                grew_at = CASE
                  WHEN EXCLUDED.tokens > u.tokens OR EXCLUDED.cost_usd > u.cost_usd
                  THEN EXCLUDED.window_end ELSE u.grew_at END,
                run_ref = coalesce(u.run_ref, EXCLUDED.run_ref)
            WHERE EXCLUDED.window_end > u.window_end`
         : "ON CONFLICT ON CONSTRAINT usage_points_once DO NOTHING"
     }`,
    [writer.workspaceId, JSON.stringify(unique(rows).map(asRecord))],
  );
}

/**
 * Keeps an export's allowed rows where the credential places them. A
 * resource the credential places nowhere (an environment that isn't
 * there) has its rows counted as rejected; an export with more points
 * than MAX_USAGE_POINTS_PER_EXPORT is refused whole.
 */
export async function ingestUsage(
  writer: TelemetryWriter,
  allowed: Allowed[],
  received: number,
): Promise<UsageIngest> {
  if (received > MAX_USAGE_POINTS_PER_EXPORT)
    throw new AppError(
      "INVALID_INPUT",
      `An export may carry at most ${MAX_USAGE_POINTS_PER_EXPORT} points.`,
    );
  let rejected = 0;
  const placed: (UsageRow & { place: UsagePlace })[] = [];
  for (const { resource, rows, kept, rejected: unread } of allowed) {
    rejected += unread;
    if (rows.length === 0) continue;
    const place = await writer.place(resource);
    if (!place) {
      rejected += kept;
      continue;
    }
    for (const row of rows) placed.push({ ...row, place });
  }
  await insert(
    writer,
    placed.filter((row) => row.temporality !== "cumulative"),
    false,
  );
  await insert(
    writer,
    placed.filter((row) => row.temporality === "cumulative"),
    true,
  );
  return { kept: placed.length, rejected };
}
