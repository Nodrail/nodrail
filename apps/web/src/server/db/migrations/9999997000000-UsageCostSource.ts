import type { MigrationInterface, QueryRunner } from "typeorm";
import { briefly } from "../batched-migration";

/**
 * Where a measured cost came from: `reported` by the agent's telemetry, or
 * `estimated` by Nodrail from the tokens at the model's list price
 * (modules/usage/prices.ts), for Codex's events, which say no cost. Token
 * counts are always reported. Every row kept before this is reported: no
 * estimate existed.
 *
 * usage_points is the busiest table, so nothing here rewrites it or holds
 * a strong lock for longer than a catalog change: a column with a constant
 * default is added without touching a row, and its check is validated on
 * its own, under a lock that lets reads and writes through. Ingest
 * deployed before this, which doesn't name the column, keeps working: its
 * rows take the default. Retention and the sweep read no cost, so the
 * maintenance role isn't granted it.
 */
const table = "nodrail.usage_points";

export class UsageCostSource9999997000000 implements MigrationInterface {
  // Separate transactions, so the table lock is released before validating.
  transaction = false;

  async up(runner: QueryRunner) {
    await briefly(runner, () =>
      runner.query(`
        ALTER TABLE ${table}
          ADD COLUMN IF NOT EXISTS cost_source text NOT NULL DEFAULT 'reported';
        ALTER TABLE ${table} ADD CONSTRAINT usage_points_cost_source
          CHECK ("cost_source" IN ('reported', 'estimated') AND ("cost_source" = 'reported' OR "cost_usd" IS NOT NULL))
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
        ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS usage_points_cost_source;
        ALTER TABLE ${table} DROP COLUMN IF EXISTS cost_source;
      `),
    );
  }
}
