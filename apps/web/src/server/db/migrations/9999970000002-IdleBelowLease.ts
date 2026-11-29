import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * An environment's idle threshold stays below the session lease (600 s):
 * a session gone quiet sends no more heartbeats, so past its lease it is
 * no longer active, and a threshold at or above the lease could never show
 * it idle. The default becomes 300 s and the bound 60 to 540 s.
 * Environments still at the old default (1200) take the new one; any other
 * threshold above the bound is brought down to it.
 */
export class IdleBelowLease9999970000002 implements MigrationInterface {
  async up(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(
      `ALTER TABLE "nodrail"."environments" DROP CONSTRAINT "environments_idle_after"`,
    );
    // As the owner, across workspaces.
    await run("ALTER TABLE nodrail.environments NO FORCE ROW LEVEL SECURITY");
    await run(
      `UPDATE "nodrail"."environments"
       SET "idle_after_seconds" = CASE WHEN "idle_after_seconds" = 1200 THEN 300 ELSE 540 END
       WHERE "idle_after_seconds" > 540`,
    );
    await run("ALTER TABLE nodrail.environments FORCE ROW LEVEL SECURITY");
    await run(
      `ALTER TABLE "nodrail"."environments" ALTER COLUMN "idle_after_seconds" SET DEFAULT '300'`,
    );
    await run(
      `ALTER TABLE "nodrail"."environments" ADD CONSTRAINT "environments_idle_after" CHECK ("idle_after_seconds" BETWEEN 60 AND 540)`,
    );
  }

  async down(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    // Every threshold kept fits the wider bound; those at the default go
    // back to the old one.
    await run(
      `ALTER TABLE "nodrail"."environments" DROP CONSTRAINT "environments_idle_after"`,
    );
    await run("ALTER TABLE nodrail.environments NO FORCE ROW LEVEL SECURITY");
    await run(
      `UPDATE "nodrail"."environments" SET "idle_after_seconds" = 1200
       WHERE "idle_after_seconds" = 300`,
    );
    await run("ALTER TABLE nodrail.environments FORCE ROW LEVEL SECURITY");
    await run(
      `ALTER TABLE "nodrail"."environments" ALTER COLUMN "idle_after_seconds" SET DEFAULT '1200'`,
    );
    await run(
      `ALTER TABLE "nodrail"."environments" ADD CONSTRAINT "environments_idle_after" CHECK ("idle_after_seconds" BETWEEN 60 AND 86400)`,
    );
  }
}
