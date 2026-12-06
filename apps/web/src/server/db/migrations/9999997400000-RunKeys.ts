import type { MigrationInterface, QueryRunner } from "typeorm";
import { briefly } from "../batched-migration";

/**
 * Declared keys: the values a team groups and limits its runs by, such as
 * `{"issue": "ENG-123"}`, only those it declared `share: cloud`. One
 * `keys` jsonb column, `{}` with none, on:
 *
 * - `runs`: a connected run's, as its hook last sent them.
 * - `active_sessions`: a live session's, from the access check, so live
 *   sessions can be counted per value (`across: key.<name>`).
 * - `run_sessions`: a session's in a run, connected or local: what joins
 *   measured usage to a value.
 * - `reported_events`: a local run's, on each event it reported.
 * - `pr_outcomes`: a merged PR's, read from its head branch with the
 *   `branch:` sources the environment's policy declares.
 *
 * Each is checked as the SDK checks keys (names `^[a-z][a-z0-9_]{0,31}$`,
 * values `^[A-Za-z0-9][A-Za-z0-9_.:#@+-]{0,127}$`), and found through a GIN
 * index (`keys @> '{"issue": "ENG-123"}'`). Row security is the tables' own.
 *
 * It replaces the built-in issue key (RunIssueKey, now a no-op), which
 * never reached a production database: where it ran, its column, check
 * and index are dropped, with nothing copied; where it didn't, there is
 * nothing to drop.
 *
 * The tables are busy, so nothing holds a strong lock for longer than a
 * catalog change: a constant default adds the column without a rewrite,
 * the check is validated on its own, and the indexes are built
 * concurrently.
 */
const TABLES = [
  "runs",
  "active_sessions",
  "run_sessions",
  "reported_events",
  "pr_outcomes",
] as const;

/** Columns the app may change on tables that grant updates column by column. */
const UPDATED_BY_COLUMN = ["runs", "active_sessions"] as const;

const CHECK = `jsonb_typeof(keys) = 'object' AND length(keys::text) <= 4096 AND NOT jsonb_path_exists(keys, '$.keyvalue() ? (!(@.key like_regex "^[a-z][a-z0-9_]{0,31}$") || @.value.type() != "string" || !(@.value like_regex "^[A-Za-z0-9][A-Za-z0-9_.:#@+-]{0,127}$"))')`;

export class RunKeys9999997400000 implements MigrationInterface {
  // Up runs outside one transaction: each catalog change is brief on its
  // own, and the indexes are built concurrently.
  transaction = false;

  async up(runner: QueryRunner) {
    for (const table of TABLES)
      await briefly(runner, () =>
        runner.query(`
          ALTER TABLE nodrail.${table}
            ADD COLUMN IF NOT EXISTS keys jsonb NOT NULL DEFAULT '{}';
          ALTER TABLE nodrail.${table} DROP CONSTRAINT IF EXISTS ${table}_keys;
          ALTER TABLE nodrail.${table} ADD CONSTRAINT ${table}_keys
            CHECK (${CHECK}) NOT VALID;
        `),
      );
    for (const table of UPDATED_BY_COLUMN)
      await briefly(runner, () =>
        runner.query(`GRANT UPDATE (keys) ON nodrail.${table} TO nodrail_app`),
      );
    for (const table of TABLES) {
      await briefly(runner, () =>
        runner.query(
          `ALTER TABLE nodrail.${table} VALIDATE CONSTRAINT ${table}_keys`,
        ),
      );
      // A build that failed leaves an invalid index: built again from scratch.
      await runner.query(
        `DROP INDEX CONCURRENTLY IF EXISTS nodrail.${table}_by_keys`,
      );
      await runner.query(
        `CREATE INDEX CONCURRENTLY ${table}_by_keys
           ON nodrail.${table} USING gin (keys jsonb_path_ops)`,
      );
      // What the built-in issue key added, where it ran.
      await runner.query(
        `DROP INDEX CONCURRENTLY IF EXISTS nodrail.${table}_by_issue`,
      );
      await briefly(runner, () =>
        runner.query(`
          ALTER TABLE nodrail.${table} DROP CONSTRAINT IF EXISTS ${table}_issue_key;
          ALTER TABLE nodrail.${table} DROP COLUMN IF EXISTS issue_key;
        `),
      );
    }
  }

  // Back to before keys: no column, check or index. RunIssueKey, the
  // migration before, is a no-op, so nothing of the issue key comes back.
  // TypeORM undoes a migration inside one transaction whatever
  // `transaction` says, so nothing here runs CONCURRENTLY; each step is
  // IF EXISTS, so a down that stopped halfway runs again.
  async down(runner: QueryRunner) {
    for (const table of TABLES)
      await runner.query(`
        DROP INDEX IF EXISTS nodrail.${table}_by_keys;
        ALTER TABLE nodrail.${table} DROP CONSTRAINT IF EXISTS ${table}_keys;
        ALTER TABLE nodrail.${table} DROP COLUMN IF EXISTS keys;
      `);
  }
}
