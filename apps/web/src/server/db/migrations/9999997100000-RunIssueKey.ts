import type { MigrationInterface, QueryRunner } from "typeorm";
import { briefly, fillInBatches } from "../batched-migration";

/**
 * Issue keys (`ENG-123`): the issue a run works on, as the person declared
 * it (NODRAIL_ISSUE or a dispatch's brief) or as its branch names it, so a
 * run's cost, verdicts and PR outcomes add up per issue.
 *
 * - `runs.issue_key`: a connected run's, as its hook last sent it.
 * - `active_sessions.issue_key`: a live session's, from the access check,
 *   so active runs can be counted per issue.
 * - `run_sessions.issue_key`: a session's in a run, connected or local:
 *   what joins measured usage to an issue.
 * - `reported_events.issue_key`: a local run's, on each event it reported.
 * - `pr_outcomes.issue_key`: a merged PR's, read from its head branch with
 *   the default pattern; outcomes kept before this are read the same way.
 *
 * Each is an identifier, never content: the same strict check as the hook's
 * (`ISSUE_KEY` in @nodrail/sdk). Row security is the tables' own, as for
 * every other column; nothing new is visible to anyone. The tables are
 * busy, so nothing holds a strong lock for longer than a catalog change:
 * the columns are added empty, their checks validated on their own, and
 * the indexes built concurrently.
 */

const ISSUE = `'^[A-Za-z][A-Za-z0-9_.-]{0,62}[A-Za-z0-9]$'`;
/** The default pattern, as `DEFAULT_ISSUE_PATTERN` reads a branch. */
const DEFAULT_PATTERN = `'[A-Z][A-Z0-9]+-[0-9]+'`;

const TABLES = [
  "runs",
  "active_sessions",
  "run_sessions",
  "reported_events",
  "pr_outcomes",
] as const;

/** Columns the app may change on tables that grant updates column by column. */
const UPDATED_BY_COLUMN = ["runs", "active_sessions"] as const;

export class RunIssueKey9999997100000 implements MigrationInterface {
  // Separate transactions: no lock is held across the scans.
  transaction = false;

  async up(runner: QueryRunner) {
    for (const table of TABLES)
      await briefly(runner, () =>
        runner.query(`
          ALTER TABLE nodrail.${table} ADD COLUMN IF NOT EXISTS issue_key text;
          ALTER TABLE nodrail.${table} DROP CONSTRAINT IF EXISTS ${table}_issue_key;
          ALTER TABLE nodrail.${table} ADD CONSTRAINT ${table}_issue_key
            CHECK (issue_key ~ ${ISSUE}) NOT VALID;
        `),
      );
    for (const table of UPDATED_BY_COLUMN)
      await briefly(runner, () =>
        runner.query(
          `GRANT UPDATE (issue_key) ON nodrail.${table} TO nodrail_app`,
        ),
      );
    // Outcomes kept before this: their head branch, read as ingest reads it.
    // Row security binds the owner too (FORCE): lifted for the backfill only.
    await briefly(runner, () =>
      runner.query(`
        DROP POLICY IF EXISTS issue_key_backfill ON nodrail.pr_outcomes;
        CREATE POLICY issue_key_backfill ON nodrail.pr_outcomes
          TO CURRENT_USER USING (true) WITH CHECK (true);
      `),
    );
    const found = `substring(t.head_branch from ${DEFAULT_PATTERN})`;
    await fillInBatches(
      runner,
      "nodrail.pr_outcomes",
      `issue_key = ${found}`,
      `issue_key IS NULL AND head_branch ~ ${DEFAULT_PATTERN}
       AND length(substring(head_branch from ${DEFAULT_PATTERN})) <= 64`,
    );
    await briefly(runner, () =>
      runner.query("DROP POLICY issue_key_backfill ON nodrail.pr_outcomes"),
    );
    for (const table of TABLES) {
      await briefly(runner, () =>
        runner.query(
          `ALTER TABLE nodrail.${table} VALIDATE CONSTRAINT ${table}_issue_key`,
        ),
      );
      // A build that failed leaves an invalid index: built again from scratch.
      await runner.query(
        `DROP INDEX CONCURRENTLY IF EXISTS nodrail.${table}_by_issue`,
      );
      await runner.query(
        `CREATE INDEX CONCURRENTLY ${table}_by_issue
           ON nodrail.${table} (workspace_id, issue_key)
           WHERE issue_key IS NOT NULL`,
      );
    }
  }

  // Undone inside the migration runner's transaction, where CONCURRENTLY
  // can't run: the index is dropped plainly, then the check and the column,
  // and the column's grants go with it.
  async down(runner: QueryRunner) {
    for (const table of TABLES)
      await briefly(runner, () =>
        runner.query(`
          DROP INDEX IF EXISTS nodrail.${table}_by_issue;
          ALTER TABLE nodrail.${table} DROP CONSTRAINT IF EXISTS ${table}_issue_key;
          ALTER TABLE nodrail.${table} DROP COLUMN IF EXISTS issue_key;
        `),
      );
  }
}
