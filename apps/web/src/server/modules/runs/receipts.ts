import "server-only";
import { z } from "zod";
import { receiptsApiQuery } from "@/contracts/v1/public-api";
import { sinceSeconds, type ReceiptListItemDto } from "@/contracts/v1/runs";
import {
  parseInput,
  parseRows,
  type WorkspaceContext,
} from "@/server/db/context";
import { findEnvironment } from "@/server/modules/workspaces";
import { storedReceipt } from "./run-events";
import { agentName } from "@nodrail/sdk/hook-runs";

/** Marks a step whose kept value holds only shared text (`keptReading`). */
export const SHARED_ONLY = "shared-only";

const receiptRow = z.object({
  run_id: z.uuid(),
  run: z.string(),
  step_key: z.string(),
  agent: z.string(),
  finished_at: z.date(),
  verdict: z.string().nullable(),
  receipt: storedReceipt.extend({ text: z.string().optional() }).nullable(),
});
type ReceiptRow = z.infer<typeof receiptRow>;

/** A declared receipt's reading, as the list shows it. */
function declaredOf(row: ReceiptRow) {
  const contract = row.receipt?.contract;
  if (!contract)
    return { state: null, contract: null, issues: [], value: null };
  return {
    state: contract.state,
    contract: contract.name,
    issues: contract.issues.map(({ path, code }) => `${path}: ${code}`),
    // A value kept before unshared text was dropped is never shown.
    value: row.receipt?.text === SHARED_ONLY ? contract.value : null,
  };
}

function itemOf(row: ReceiptRow): ReceiptListItemDto {
  const contract = row.receipt?.contract;
  return {
    runId: row.run_id,
    run: row.run,
    step: row.step_key,
    agent: row.agent,
    finishedAt: row.finished_at,
    verdict: row.verdict,
    findings: contract ? contract.findings : (row.receipt?.findings ?? []),
    usage: row.receipt?.usage ?? {},
    ...declaredOf(row),
  };
}

/**
 * Finished steps' receipts in this environment, newest first, narrowed by
 * agent, verdict (`none`: no verdict) and a span back from now. Runs follow
 * the same visibility as the runs list.
 */
export async function listReceipts(
  context: WorkspaceContext,
  environmentSlug: string,
  rawQuery: unknown = {},
): Promise<ReceiptListItemDto[]> {
  const query = parseInput(receiptsApiQuery, rawQuery);
  const environment = await findEnvironment(context, environmentSlug);
  const rows = parseRows(
    receiptRow,
    await context.manager.query(
      `SELECT s.run_id, r.key AS run, s.step_key, s.agent, s.finished_at,
              s.verdict, s.receipt
       FROM nodrail.run_steps s
       JOIN nodrail.runs r ON r.workspace_id = s.workspace_id AND r.id = s.run_id
       WHERE s.workspace_id = $1 AND r.environment_id = $2
         AND s.finished_at IS NOT NULL
         AND ($3::text IS NULL OR s.agent = $3)
         AND ($4::text IS NULL OR s.verdict = $4
              OR ($4 = 'none' AND s.verdict IS NULL))
         AND ($5::int IS NULL
              OR s.finished_at >= clock_timestamp() - make_interval(secs => $5))
       ORDER BY s.finished_at DESC, s.id DESC
       LIMIT $6`,
      [
        context.workspaceId,
        environment.id,
        query.agent ? agentName(query.agent) : null,
        query.verdict ?? null,
        query.since ? sinceSeconds(query.since) : null,
        query.limit,
      ],
    ),
  );
  return rows.map(itemOf);
}
