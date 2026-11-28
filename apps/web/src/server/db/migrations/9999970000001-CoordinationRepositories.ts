import type { MigrationInterface, QueryRunner } from "typeorm";

const UUID = "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'";

/**
 * Coordination within one repository: a run's touches keep the digest of
 * the repository they were in, so two runs only overlap on the same file
 * of the same repository, and a path lock taken by an installation
 * enrolled for the whole environment is scoped to its repository
 * (`repo:<sha256>`), never to every repository there.
 *
 * The sweep also removes the run slots (`max_active_runs` reservations,
 * and their `run:<ref>` leases) a month after they were given back.
 */
export class CoordinationRepositories9999970000001 implements MigrationInterface {
  async up(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(`ALTER TABLE "nodrail"."run_touches" ADD "repository" text`);
    await run(
      `ALTER TABLE "nodrail"."run_touches" ADD CONSTRAINT "run_touches_repository" CHECK ("repository" IS NULL OR "repository" ~ '^[0-9a-f]{64}$')`,
    );
    await run(
      "GRANT UPDATE (repository) ON nodrail.run_touches TO nodrail_app",
    );
    await run(
      `ALTER TABLE "nodrail"."path_locks" DROP CONSTRAINT "path_locks_scope"`,
    );
    await run(
      `ALTER TABLE "nodrail"."path_locks" ADD CONSTRAINT "path_locks_scope" CHECK ("scope_key" = 'environment' OR "scope_key" ~ '^repo:[0-9a-f]{64}$' OR "scope_key" ~ ${UUID})`,
    );
    // Given-back run slots, and then their leases, once a month old.
    await run(
      "GRANT SELECT (lease_id, settled_at), DELETE ON nodrail.budget_reservations TO nodrail_maintenance",
    );
    await run(`
      CREATE POLICY maintenance_run_leases ON nodrail.budget_leases
        FOR ALL TO nodrail_maintenance USING (call_key LIKE 'run:%')
    `);
    await run(
      "GRANT SELECT (id, workspace_id, call_key), DELETE ON nodrail.budget_leases TO nodrail_maintenance",
    );
  }

  async down(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(
      "REVOKE SELECT (id, workspace_id, call_key), DELETE ON nodrail.budget_leases FROM nodrail_maintenance",
    );
    await run("DROP POLICY maintenance_run_leases ON nodrail.budget_leases");
    await run(
      "REVOKE SELECT (lease_id, settled_at), DELETE ON nodrail.budget_reservations FROM nodrail_maintenance",
    );
    // A repository's lock has no scope before this: it is let go (a lock
    // lives a lease at most), as the owner, across workspaces.
    await run("ALTER TABLE nodrail.path_locks NO FORCE ROW LEVEL SECURITY");
    await run(`DELETE FROM nodrail.path_locks WHERE scope_key LIKE 'repo:%'`);
    await run("ALTER TABLE nodrail.path_locks FORCE ROW LEVEL SECURITY");
    await run(
      `ALTER TABLE "nodrail"."path_locks" DROP CONSTRAINT "path_locks_scope"`,
    );
    await run(
      `ALTER TABLE "nodrail"."path_locks" ADD CONSTRAINT "path_locks_scope" CHECK ("scope_key" = 'environment' OR "scope_key" ~ ${UUID})`,
    );
    await run(
      "REVOKE UPDATE (repository) ON nodrail.run_touches FROM nodrail_app",
    );
    await run(
      `ALTER TABLE "nodrail"."run_touches" DROP CONSTRAINT "run_touches_repository"`,
    );
    await run(`ALTER TABLE "nodrail"."run_touches" DROP COLUMN "repository"`);
  }
}
