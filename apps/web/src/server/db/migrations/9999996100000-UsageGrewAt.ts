import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * When a measured usage point last grew, so idleness can tell a session
 * that still spends tokens from one whose exporter only re-sends the same
 * total. A delta point or an event is new spend at its window's end. A
 * cumulative total is replaced on every export, spent or not, so its
 * `window_end` moves forward either way; `grew_at` moves only when the
 * total rises (ingest sets it). Rows kept before this take their window's
 * end, the most that is known of them. The coordination sweep reads it, as
 * it reads the token counts (IdleSpend).
 */
export class UsageGrewAt9999996100000 implements MigrationInterface {
  async up(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(
      `ALTER TABLE "nodrail"."usage_points" ADD "grew_at" TIMESTAMP WITH TIME ZONE`,
    );
    // As the owner, across workspaces.
    await run("ALTER TABLE nodrail.usage_points NO FORCE ROW LEVEL SECURITY");
    await run(`UPDATE "nodrail"."usage_points" SET "grew_at" = "window_end"`);
    await run("ALTER TABLE nodrail.usage_points FORCE ROW LEVEL SECURITY");
    await run(
      `ALTER TABLE "nodrail"."usage_points" ALTER COLUMN "grew_at" SET NOT NULL`,
    );
    await run(
      `ALTER TABLE "nodrail"."usage_points" ADD CONSTRAINT "usage_points_grew" CHECK ("grew_at" BETWEEN "window_start" AND "window_end")`,
    );
    await run(
      `GRANT SELECT (grew_at) ON nodrail.usage_points TO nodrail_maintenance`,
    );
  }

  async down(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(
      `REVOKE SELECT (grew_at) ON nodrail.usage_points FROM nodrail_maintenance`,
    );
    await run(
      `ALTER TABLE "nodrail"."usage_points" DROP CONSTRAINT "usage_points_grew"`,
    );
    await run(`ALTER TABLE "nodrail"."usage_points" DROP COLUMN "grew_at"`);
  }
}
