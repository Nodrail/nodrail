import type { MigrationInterface, QueryRunner } from "typeorm";
import { briefly } from "../batched-migration";

/**
 * Once added a built-in issue key (`issue_key` on runs, active_sessions,
 * run_sessions, reported_events and pr_outcomes). Declared keys replaced
 * it before it was relied on: RunKeys (9999997400000) adds a `keys` column
 * instead, and on a database where this ran (never a production one)
 * drops what this added, copying nothing.
 *
 * Kept, doing nothing, rather than deleted: a database where this ran has
 * it in nodrail_migrations, and reverting through it must still find it.
 * Its `down` still drops what it once added, if anything is left, so
 * reverting past it leaves no trace either way.
 */
const TABLES = [
  "runs",
  "active_sessions",
  "run_sessions",
  "reported_events",
  "pr_outcomes",
] as const;

export class RunIssueKey9999997100000 implements MigrationInterface {
  transaction = false;

  async up() {
    // Nothing: see RunKeys.
  }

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
