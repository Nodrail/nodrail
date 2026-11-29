import type { MigrationInterface, QueryRunner } from "typeorm";
import { briefly, fillInBatches, requireFilled } from "../batched-migration";

/**
 * When a measured usage point last grew, so idleness can tell a session
 * that still spends tokens from one whose exporter only re-sends the same
 * total. A delta point or an event is new spend at its window's end. A
 * cumulative total is replaced on every export, spent or not, so its
 * `window_end` moves forward either way; `grew_at` moves only when the
 * total rises (ingest sets it). Rows kept before this take their window's
 * end, the most that is known of them. The coordination sweep reads it, as
 * it reads the token counts (IdleSpend).
 *
 * usage_points is the busiest table, and ingest, telemetry budgets and the
 * access check itself (idleness) read it, so nothing here holds a strong
 * lock for longer than a catalog change: the column is added nullable, kept
 * filled for writers that do not name it (the `usage_points_grew_at`
 * trigger, so one deployed before this keeps working), backfilled a
 * thousand rows per transaction, and its checks are validated on their own,
 * under a lock that lets reads and writes through.
 */
const table = "nodrail.usage_points";

export class UsageGrewAt9999996100000 implements MigrationInterface {
  // Separate transactions, so the table lock is released before the backfill.
  transaction = false;

  async up(runner: QueryRunner) {
    await briefly(runner, () =>
      runner.query(`
        ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS grew_at timestamptz;
        CREATE OR REPLACE FUNCTION nodrail.usage_points_grew_at() RETURNS trigger
          LANGUAGE plpgsql SET search_path = pg_catalog AS $$
          BEGIN
            NEW.grew_at := NEW.window_end;
            RETURN NEW;
          END $$;
        DROP TRIGGER IF EXISTS usage_points_grew_at ON ${table};
        CREATE TRIGGER usage_points_grew_at BEFORE INSERT ON ${table}
          FOR EACH ROW WHEN (NEW.grew_at IS NULL)
          EXECUTE FUNCTION nodrail.usage_points_grew_at();
        GRANT SELECT (grew_at) ON ${table} TO nodrail_maintenance;
        -- Row security binds the owner too (FORCE): lifted for the backfill only.
        DROP POLICY IF EXISTS grew_at_backfill ON ${table};
        CREATE POLICY grew_at_backfill ON ${table}
          TO CURRENT_USER USING (true) WITH CHECK (true);
      `),
    );
    await fillInBatches(
      runner,
      table,
      "grew_at = t.window_end",
      "grew_at IS NULL",
    );
    await briefly(runner, () =>
      runner.query(`DROP POLICY grew_at_backfill ON ${table}`),
    );
    await requireFilled(runner, table, "grew_at");
    await briefly(runner, () =>
      runner.query(
        `ALTER TABLE ${table} ADD CONSTRAINT usage_points_grew
           CHECK (grew_at BETWEEN window_start AND window_end) NOT VALID`,
      ),
    );
    await briefly(runner, () =>
      runner.query(
        `ALTER TABLE ${table} VALIDATE CONSTRAINT usage_points_grew`,
      ),
    );
  }

  async down(runner: QueryRunner) {
    await briefly(runner, () =>
      runner.query(`
        DROP TRIGGER IF EXISTS usage_points_grew_at ON ${table};
        DROP FUNCTION IF EXISTS nodrail.usage_points_grew_at();
        REVOKE SELECT (grew_at) ON ${table} FROM nodrail_maintenance;
        ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS usage_points_grew;
        ALTER TABLE ${table} DROP COLUMN IF EXISTS grew_at;
      `),
    );
  }
}
