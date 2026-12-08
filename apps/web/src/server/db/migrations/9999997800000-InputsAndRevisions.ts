import type { MigrationInterface, QueryRunner } from "typeorm";
import { briefly } from "../batched-migration";

/**
 * Job inputs and agent revisions (J5):
 *
 * - `run_steps.revision`: the digest of the agent's definition that
 *   finished a step (`step.revision`), so step queries group by it as they
 *   group reported steps (whose digest is in `reported_events.details`).
 *   A digest, set with the finish; never a value of the work.
 * - `run_attempts.inputs`: what a job attempt's inputs read (`run.inputs`):
 *   each input's saved query, its digest, source and count, and the steps
 *   it showed, by run ref and step id. Ids only, set with the start.
 *
 * Two nullable columns, nothing backfilled: older steps and attempts have
 * none. The tables are busy, so nothing holds a strong lock for longer
 * than a catalog change: each column and its check are added on their
 * own, the check `NOT VALID`, and validated after, which scans the table
 * under a lock that lets writes go on. Going down drops both, and what
 * they held with them.
 */
const COLUMNS = [
  {
    table: "run_steps",
    column: "revision",
    type: "text",
    check: "run_steps_revision",
    rule: `"revision" IS NULL OR ("revision" ~ '^sha256:[0-9a-f]{64}$' AND "finished_at" IS NOT NULL)`,
  },
  {
    table: "run_attempts",
    column: "inputs",
    type: "jsonb",
    check: "run_attempts_inputs",
    rule: `"inputs" IS NULL OR (jsonb_typeof("inputs") = 'array' AND pg_column_size("inputs") <= 32768 AND "started_at" IS NOT NULL)`,
  },
] as const;

export class InputsAndRevisions9999997800000 implements MigrationInterface {
  // Up runs outside one transaction: each catalog change is brief on its
  // own, and each check is validated without blocking writes.
  transaction = false;

  async up(runner: QueryRunner) {
    for (const { table, column, type, check, rule } of COLUMNS)
      await briefly(runner, () =>
        runner.query(`
          ALTER TABLE nodrail.${table} ADD COLUMN IF NOT EXISTS ${column} ${type};
          ALTER TABLE nodrail.${table} DROP CONSTRAINT IF EXISTS ${check};
          ALTER TABLE nodrail.${table} ADD CONSTRAINT ${check}
            CHECK (${rule}) NOT VALID;
        `),
      );
    // A finish sets the revision; a start, which may come after its end, the inputs.
    for (const { table, column } of COLUMNS)
      await briefly(runner, () =>
        runner.query(
          `GRANT UPDATE (${column}) ON nodrail.${table} TO nodrail_app`,
        ),
      );
    for (const { table, check } of COLUMNS)
      await briefly(runner, () =>
        runner.query(
          `ALTER TABLE nodrail.${table} VALIDATE CONSTRAINT ${check}`,
        ),
      );
  }

  // TypeORM undoes a migration inside one transaction whatever
  // `transaction` says; each step is IF EXISTS, so a down that stopped
  // halfway runs again. Each column's grant and check go with it.
  async down(runner: QueryRunner) {
    for (const { table, column, check } of COLUMNS)
      await runner.query(`
        ALTER TABLE nodrail.${table} DROP CONSTRAINT IF EXISTS ${check};
        ALTER TABLE nodrail.${table} DROP COLUMN IF EXISTS ${column};
      `);
  }
}
