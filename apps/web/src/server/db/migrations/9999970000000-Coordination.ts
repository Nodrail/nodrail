import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Coordinating parallel agents (M5): the registry of active sessions the
 * hook's heartbeats keep, the paths each run touched (sha256 digests of
 * repository-relative paths, never the paths), and who holds each path
 * lock. An environment says when a session counts as idle, and a
 * `max_active_runs` slot is a budget reservation whose lease expires.
 */
export class Coordination9999970000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(
      `CREATE TABLE "nodrail"."active_sessions" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "workspace_id" uuid NOT NULL, "environment_id" uuid NOT NULL, "installation_id" uuid NOT NULL, "agent_id" uuid NOT NULL, "project_id" uuid, "user_id" uuid, "session_ref" text NOT NULL, "run_ref" text NOT NULL, "run_id" uuid, "host" text NOT NULL, "started_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), "last_seen_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), "last_call_at" TIMESTAMP WITH TIME ZONE, "lease_expires_at" TIMESTAMP WITH TIME ZONE NOT NULL, "ended_at" TIMESTAMP WITH TIME ZONE, "idle_flagged_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "active_sessions_once" UNIQUE ("workspace_id", "installation_id", "session_ref"), CONSTRAINT "active_sessions_times" CHECK ("last_seen_at" >= "started_at" AND "lease_expires_at" > "last_seen_at"), CONSTRAINT "active_sessions_host" CHECK ("host" ~ '^[a-z][a-z0-9-]{0,39}$'), CONSTRAINT "active_sessions_run_ref" CHECK ("run_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "active_sessions_session_ref" CHECK ("session_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "PK_8adff44cf2b22fd7ac602019bf6" PRIMARY KEY ("id"))`,
    );
    await run(
      `CREATE INDEX "active_sessions_by_run" ON "nodrail"."active_sessions"  ("workspace_id", "run_ref") `,
    );
    await run(
      `CREATE INDEX "active_sessions_live" ON "nodrail"."active_sessions"  ("workspace_id", "environment_id", "project_id", "lease_expires_at") WHERE "ended_at" IS NULL`,
    );
    await run(
      `CREATE TABLE "nodrail"."run_touches" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "workspace_id" uuid NOT NULL, "environment_id" uuid NOT NULL, "project_id" uuid, "run_ref" text NOT NULL, "run_id" uuid, "path_digest" text NOT NULL, "first_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), "last_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), "touches" integer NOT NULL DEFAULT '1', CONSTRAINT "run_touches_once" UNIQUE ("workspace_id", "environment_id", "run_ref", "path_digest"), CONSTRAINT "run_touches_count" CHECK ("touches" >= 1 AND "last_at" >= "first_at"), CONSTRAINT "run_touches_path_digest" CHECK ("path_digest" ~ '^[0-9a-f]{64}$'), CONSTRAINT "run_touches_run_ref" CHECK ("run_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "PK_1eb493815d78cc45c8c219b5dad" PRIMARY KEY ("id"))`,
    );
    await run(
      `CREATE INDEX "run_touches_by_path" ON "nodrail"."run_touches"  ("workspace_id", "environment_id", "project_id", "path_digest") `,
    );
    await run(
      `CREATE TABLE "nodrail"."path_locks" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "workspace_id" uuid NOT NULL, "environment_id" uuid NOT NULL, "scope_key" text NOT NULL, "lock_key" text NOT NULL, "run_ref" text NOT NULL, "run_id" uuid, "session_ref" text NOT NULL, "acquired_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), "expires_at" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "path_locks_once" UNIQUE ("workspace_id", "environment_id", "scope_key", "lock_key"), CONSTRAINT "path_locks_times" CHECK ("expires_at" > "acquired_at"), CONSTRAINT "path_locks_session_ref" CHECK ("session_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "path_locks_run_ref" CHECK ("run_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "path_locks_lock_key" CHECK ("lock_key" ~ '^[a-z0-9][a-z0-9_-]{0,62}$'), CONSTRAINT "path_locks_scope" CHECK ("scope_key" = 'environment' OR "scope_key" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'), CONSTRAINT "PK_9ad7f4cdd126c70a0cd99a03d3a" PRIMARY KEY ("id"))`,
    );
    await run(
      `ALTER TABLE "nodrail"."environments" ADD "idle_after_seconds" integer NOT NULL DEFAULT '1200'`,
    );
    await run(
      `ALTER TABLE "nodrail"."budget_reservations" ADD "expires_at" TIMESTAMP WITH TIME ZONE`,
    );
    await run(
      `ALTER TABLE "nodrail"."environments" ADD CONSTRAINT "environments_idle_after" CHECK ("idle_after_seconds" BETWEEN 60 AND 86400)`,
    );
    await run(
      `ALTER TABLE "nodrail"."active_sessions" ADD CONSTRAINT "FK_f9bcf0ff7013e0268963b794c16" FOREIGN KEY ("installation_id", "workspace_id", "agent_id", "environment_id") REFERENCES "nodrail"."installations"("id","workspace_id","agent_id","environment_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await run(
      `ALTER TABLE "nodrail"."run_touches" ADD CONSTRAINT "FK_d1c77fb2ff3bb531adcf2e53f7d" FOREIGN KEY ("environment_id", "workspace_id") REFERENCES "nodrail"."environments"("id","workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await run(
      `ALTER TABLE "nodrail"."path_locks" ADD CONSTRAINT "FK_be3a4b0b12dbb7b957916146a2d" FOREIGN KEY ("environment_id", "workspace_id") REFERENCES "nodrail"."environments"("id","workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    for (const table of TABLES) {
      await run(`ALTER TABLE nodrail.${table} ENABLE ROW LEVEL SECURITY`);
      await run(`ALTER TABLE nodrail.${table} FORCE ROW LEVEL SECURITY`);
      await run(`
        CREATE POLICY tenant ON nodrail.${table}
          USING (workspace_id = nodrail.current_workspace_id())
          WITH CHECK (workspace_id = nodrail.current_workspace_id())
      `);
      // People who see only some agents see only their sessions' runs.
      await run(`
        CREATE POLICY member_scope ON nodrail.${table}
          AS RESTRICTIVE FOR SELECT TO nodrail_member_read
          USING (${MEMBER_SCOPE[table]})
      `);
      await run(
        `GRANT SELECT, INSERT, UPDATE (${UPDATABLE[table]}), DELETE ON nodrail.${table} TO nodrail_app`,
      );
      await run(`GRANT SELECT ON nodrail.${table} TO nodrail_member_read`);
      // The sweep ends expired sessions, flags idle ones and removes old rows.
      await run(`
        CREATE POLICY maintenance ON nodrail.${table}
          FOR ALL TO nodrail_maintenance USING (true) WITH CHECK (true)
      `);
      await run(
        `GRANT SELECT (${SWEPT[table].read})${SWEPT[table].update ? `, UPDATE (${SWEPT[table].update})` : ""}, DELETE ON nodrail.${table} TO nodrail_maintenance`,
      );
    }
    // An environment's idle threshold is a workspace setting.
    await run(
      "GRANT UPDATE (idle_after_seconds) ON nodrail.environments TO nodrail_app",
    );
    // The sweep reads each environment's threshold, and nothing else of it.
    await run(`
      CREATE POLICY maintenance_idle ON nodrail.environments
        FOR SELECT TO nodrail_maintenance USING (true)
    `);
    await run(
      "GRANT SELECT (id, workspace_id, idle_after_seconds) ON nodrail.environments TO nodrail_maintenance",
    );
    // Heartbeats move a run slot's lease forward; the sweep releases it once
    // it has run out, as the runtime would. No other reservation is touched.
    await run(
      "GRANT UPDATE (expires_at, unknown_after) ON nodrail.budget_reservations TO nodrail_app",
    );
    await run(`
      CREATE POLICY maintenance_leases ON nodrail.budget_reservations
        FOR ALL TO nodrail_maintenance
        USING (expires_at IS NOT NULL) WITH CHECK (expires_at IS NOT NULL)
    `);
    await run(
      "GRANT SELECT (id, workspace_id, state, expires_at), UPDATE (state, settled_by, settled_at) ON nodrail.budget_reservations TO nodrail_maintenance",
    );
  }

  async down(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(
      "REVOKE SELECT (id, workspace_id, state, expires_at), UPDATE (state, settled_by, settled_at) ON nodrail.budget_reservations FROM nodrail_maintenance",
    );
    await run("DROP POLICY maintenance_leases ON nodrail.budget_reservations");
    await run(
      "REVOKE UPDATE (expires_at, unknown_after) ON nodrail.budget_reservations FROM nodrail_app",
    );
    await run(
      "REVOKE SELECT (id, workspace_id, idle_after_seconds) ON nodrail.environments FROM nodrail_maintenance",
    );
    await run("DROP POLICY maintenance_idle ON nodrail.environments");
    await run(
      "REVOKE UPDATE (idle_after_seconds) ON nodrail.environments FROM nodrail_app",
    );
    // Policies, grants, indexes and keys go with each table.
    await run(
      `ALTER TABLE "nodrail"."path_locks" DROP CONSTRAINT "FK_be3a4b0b12dbb7b957916146a2d"`,
    );
    await run(
      `ALTER TABLE "nodrail"."run_touches" DROP CONSTRAINT "FK_d1c77fb2ff3bb531adcf2e53f7d"`,
    );
    await run(
      `ALTER TABLE "nodrail"."active_sessions" DROP CONSTRAINT "FK_f9bcf0ff7013e0268963b794c16"`,
    );
    await run(
      `ALTER TABLE "nodrail"."environments" DROP CONSTRAINT "environments_idle_after"`,
    );
    await run(
      `ALTER TABLE "nodrail"."budget_reservations" DROP COLUMN "expires_at"`,
    );
    await run(
      `ALTER TABLE "nodrail"."environments" DROP COLUMN "idle_after_seconds"`,
    );
    await run(`DROP TABLE "nodrail"."path_locks"`);
    await run(`DROP INDEX "nodrail"."run_touches_by_path"`);
    await run(`DROP TABLE "nodrail"."run_touches"`);
    await run(`DROP INDEX "nodrail"."active_sessions_live"`);
    await run(`DROP INDEX "nodrail"."active_sessions_by_run"`);
    await run(`DROP TABLE "nodrail"."active_sessions"`);
  }
}

const TABLES = ["active_sessions", "run_touches", "path_locks"] as const;
type Table = (typeof TABLES)[number];

const visibleRun = (table: string) =>
  `EXISTS (SELECT 1 FROM nodrail.active_sessions s
    WHERE s.workspace_id = ${table}.workspace_id AND s.run_ref = ${table}.run_ref)`;

const MEMBER_SCOPE: Record<Table, string> = {
  active_sessions: "installation_id IN (SELECT id FROM nodrail.installations)",
  run_touches: visibleRun("run_touches"),
  path_locks: visibleRun("path_locks"),
};

const UPDATABLE: Record<Table, string> = {
  active_sessions:
    "project_id, user_id, run_ref, run_id, host, last_seen_at, last_call_at, lease_expires_at, ended_at, idle_flagged_at",
  run_touches: "run_id, last_at, touches",
  path_locks: "run_ref, run_id, session_ref, acquired_at, expires_at",
};

const SWEPT: Record<Table, { read: string; update?: string }> = {
  active_sessions: {
    read: "id, workspace_id, environment_id, session_ref, run_ref, started_at, last_seen_at, last_call_at, lease_expires_at, ended_at, idle_flagged_at",
    update: "ended_at, idle_flagged_at",
  },
  run_touches: { read: "id, last_at" },
  path_locks: { read: "id, expires_at" },
};
