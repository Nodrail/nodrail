import type { MigrationInterface, QueryRunner } from "typeorm";
import { briefly, fillInBatches, requireFilled } from "../batched-migration";

/**
 * `runs.key_ref`: the run key's hash as reports name a run (the first 32
 * hex characters of its SHA-256), kept by the `runs_key_ref` trigger, so
 * connected runs, local runs and measured usage join on one value. The
 * column is filled in batches, and only then made NOT NULL and indexed.
 */

const keyRef = (column: string) =>
  `substr(encode(sha256(convert_to(${column}, 'UTF8')), 'hex'), 1, 32)`;

export class RunKeyRef9999950100000 implements MigrationInterface {
  // Separate transactions, so the table lock is released before the backfill.
  transaction = false;

  async up(runner: QueryRunner) {
    await briefly(runner, () =>
      runner.query(`
        ALTER TABLE nodrail.runs ADD COLUMN IF NOT EXISTS key_ref text;
        CREATE OR REPLACE FUNCTION nodrail.runs_key_ref() RETURNS trigger
          LANGUAGE plpgsql SET search_path = pg_catalog AS $$
          BEGIN
            NEW.key_ref := ${keyRef("NEW.key")};
            RETURN NEW;
          END $$;
        DROP TRIGGER IF EXISTS runs_key_ref ON nodrail.runs;
        CREATE TRIGGER runs_key_ref BEFORE INSERT OR UPDATE OF key
          ON nodrail.runs FOR EACH ROW EXECUTE FUNCTION nodrail.runs_key_ref();
        -- Row security binds the owner too (FORCE): lifted for the backfill only.
        DROP POLICY IF EXISTS key_ref_backfill ON nodrail.runs;
        CREATE POLICY key_ref_backfill ON nodrail.runs
          TO CURRENT_USER USING (true) WITH CHECK (true);
      `),
    );
    await fillInBatches(
      runner,
      "nodrail.runs",
      `key_ref = ${keyRef("t.key")}`,
      "key_ref IS NULL",
    );
    await briefly(runner, () =>
      runner.query("DROP POLICY key_ref_backfill ON nodrail.runs"),
    );
    await requireFilled(runner, "nodrail.runs", "key_ref");
    await briefly(runner, () =>
      runner.query(
        "CREATE INDEX IF NOT EXISTS runs_key_ref ON nodrail.runs (workspace_id, environment_id, key_ref)",
      ),
    );
  }

  async down(runner: QueryRunner) {
    await briefly(runner, () =>
      runner.query(`
        DROP INDEX IF EXISTS nodrail.runs_key_ref;
        DROP TRIGGER IF EXISTS runs_key_ref ON nodrail.runs;
        DROP FUNCTION IF EXISTS nodrail.runs_key_ref();
        ALTER TABLE nodrail.runs DROP COLUMN IF EXISTS key_ref;
      `),
    );
  }
}
