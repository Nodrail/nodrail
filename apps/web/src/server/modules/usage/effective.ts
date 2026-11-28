import "server-only";

/**
 * The one rule that keeps measured usage from being counted twice. Claude
 * Code reports the same requests twice when both its metrics and its
 * events are on: as counters and as `api_request` events. So for a session
 * that sent any event, only its events count; otherwise its counters do.
 * The rule holds for the session as a whole, whatever window is read.
 *
 * Every reader of `usage_points` (run usage, spend, budgets, outcomes, the
 * dashboard) goes through this CTE body and never sums the table itself:
 *
 *     WITH effective AS (${effectiveUsage("p.workspace_id = $1 AND …")})
 *     SELECT … FROM effective
 *
 * `where` is a condition on `p`, the usage_points row. `columns` are the
 * ones the reader keeps, every one unless it says (a reader whose role may
 * read only some, such as the maintenance sweep's, names them).
 */
export const effectiveUsage = (where: string, columns = "p.*") => `
  SELECT ${columns} FROM nodrail.usage_points p
  WHERE (${where})
    AND (p.signal = 'log' OR NOT EXISTS (
      SELECT 1 FROM nodrail.usage_points l
      WHERE l.workspace_id = p.workspace_id
        AND l.environment_id = p.environment_id
        AND l.session_ref = p.session_ref
        AND l.signal = 'log'))`;
