import type { MigrationInterface, QueryRunner } from "typeorm";
import { briefly, fillInBatches } from "../batched-migration";

/**
 * Where a measured cost came from: `reported` by the agent's telemetry, or
 * `estimated` by Nodrail from the tokens at the model's list price
 * (modules/usage/prices.ts), for Codex's events, which say no cost. A token
 * count is `reported`, or `unpriced` when its request got no cost at all,
 * so a total can say part of the usage has none.
 *
 * Rows kept before this have no estimate: a cost is reported, and so is a
 * token count, except Codex's, whose requests never had a cost, which are
 * marked `unpriced_historic`: shown as unpriced, but never holding a spend
 * budget, which only usage marked `unpriced` at ingest does, so deploying
 * this holds no budget that wasn't held before. (A Claude Code
 * `api_request` kept before this without `cost_usd` keeps `reported`
 * tokens: which request a row came from isn't kept, so it can't be told.)
 *
 * It may run where this migration ran before under its earlier number
 * (9999997000000): the column is kept, the earlier check is replaced, and
 * the Codex token rows that one marked `unpriced` are marked
 * `unpriced_historic` too.
 *
 * usage_points is the busiest table, so nothing here holds a strong lock
 * for longer than a catalog change: a column with a constant default is
 * added without touching a row (ingest deployed before this, which doesn't
 * name it, keeps working: its rows take the default), Codex's token rows
 * are marked a thousand per transaction, and the check is validated on its
 * own, under a lock that lets reads and writes through. Retention and the
 * sweep read no cost, so the maintenance role isn't granted the column.
 */
const table = "nodrail.usage_points";

export class UsageCostSource9999997300000 implements MigrationInterface {
  // Separate transactions, so the table lock is released before the backfill.
  transaction = false;

  async up(runner: QueryRunner) {
    await briefly(runner, () =>
      runner.query(`
        ALTER TABLE ${table}
          ADD COLUMN IF NOT EXISTS cost_source text NOT NULL DEFAULT 'reported';
        -- The earlier number's check knows no 'unpriced_historic'.
        ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS usage_points_cost_source;
        -- Row security binds the owner too (FORCE): lifted for the backfill only.
        DROP POLICY IF EXISTS cost_source_backfill ON ${table};
        CREATE POLICY cost_source_backfill ON ${table}
          TO CURRENT_USER USING (true) WITH CHECK (true);
      `),
    );
    try {
      await fillInBatches(
        runner,
        table,
        "cost_source = 'unpriced_historic'",
        "source = 'codex.sse_event' AND tokens IS NOT NULL AND cost_source IN ('reported', 'unpriced')",
      );
    } finally {
      // Lifted for the backfill only, whatever became of it.
      await briefly(runner, () =>
        runner.query(`DROP POLICY IF EXISTS cost_source_backfill ON ${table}`),
      );
    }
    await briefly(runner, () =>
      runner.query(`
        ALTER TABLE ${table} ADD CONSTRAINT usage_points_cost_source
          CHECK ("cost_source" IN ('reported', 'estimated', 'unpriced', 'unpriced_historic') AND ("cost_source" <> 'estimated' OR "cost_usd" IS NOT NULL) AND ("cost_source" NOT IN ('unpriced', 'unpriced_historic') OR "tokens" IS NOT NULL))
          NOT VALID;
      `),
    );
    await briefly(runner, () =>
      runner.query(
        `ALTER TABLE ${table} VALIDATE CONSTRAINT usage_points_cost_source`,
      ),
    );
  }

  async down(runner: QueryRunner) {
    await briefly(runner, () =>
      runner.query(`
        DROP POLICY IF EXISTS cost_source_backfill ON ${table};
        ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS usage_points_cost_source;
        ALTER TABLE ${table} DROP COLUMN IF EXISTS cost_source;
      `),
    );
  }
}
