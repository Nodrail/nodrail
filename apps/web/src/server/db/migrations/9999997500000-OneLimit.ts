import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * One admission for every run limit, by (limit, value), counted from the
 * registry instead of reserved:
 *
 * - `active_dispatches`: each subagent dispatch a limit counts
 *   (`count: dispatches`), from its access check until its outcome, its
 *   session's turn or end, or its lease runs out. Its value only as a
 *   digest. Row security is active_sessions': its own workspace, people who
 *   see some agents only their installations' rows, and the sweep removes
 *   what ran out.
 * - `active_sessions.started_at`: a session that comes back after it ended
 *   starts again, so it queues behind the sessions live now.
 * - Admission windows (`active-runs:*` budget windows) are no longer made:
 *   admissions queue on an advisory lock. The sweep removes those left
 *   once no run slot holds them.
 */
export class OneLimit9999997500000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    const run = (sql: string) => runner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(
      `CREATE TABLE "nodrail"."active_dispatches" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "workspace_id" uuid NOT NULL, "environment_id" uuid NOT NULL, "installation_id" uuid NOT NULL, "agent_id" uuid NOT NULL, "project_id" uuid, "limit_id" text NOT NULL, "value_digest" text NOT NULL, "call_key" text NOT NULL, "session_ref" text NOT NULL, "run_ref" text NOT NULL, "run_id" uuid, "started_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), "lease_expires_at" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "active_dispatches_once" UNIQUE ("workspace_id", "installation_id", "call_key", "limit_id"), CONSTRAINT "active_dispatches_times" CHECK ("lease_expires_at" > "started_at"), CONSTRAINT "active_dispatches_call" CHECK (length("call_key") BETWEEN 1 AND 200), CONSTRAINT "active_dispatches_limit" CHECK ("limit_id" ~ '^[a-z0-9][a-z0-9_-]{0,62}$'), CONSTRAINT "active_dispatches_value" CHECK ("value_digest" ~ '^[0-9a-f]{64}$'), CONSTRAINT "active_dispatches_run_ref" CHECK ("run_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "active_dispatches_session_ref" CHECK ("session_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "PK_c6ca3fa40d1b105eb25c66f466f" PRIMARY KEY ("id"))`,
    );
    await run(
      `CREATE INDEX "active_dispatches_by_session" ON "nodrail"."active_dispatches"  ("workspace_id", "installation_id", "session_ref") `,
    );
    await run(
      `CREATE INDEX "active_dispatches_by_value" ON "nodrail"."active_dispatches"  ("workspace_id", "environment_id", "limit_id", "value_digest", "lease_expires_at") `,
    );
    await run(
      `ALTER TABLE "nodrail"."active_dispatches" ADD CONSTRAINT "FK_b5dae7ad45c1d043860648abebc" FOREIGN KEY ("installation_id", "workspace_id", "agent_id", "environment_id") REFERENCES "nodrail"."installations"("id","workspace_id","agent_id","environment_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    const on = "nodrail.active_dispatches";
    await run(`ALTER TABLE ${on} ENABLE ROW LEVEL SECURITY`);
    await run(`ALTER TABLE ${on} FORCE ROW LEVEL SECURITY`);
    await run(`CREATE POLICY tenant ON ${on}
      USING (workspace_id = nodrail.current_workspace_id())
      WITH CHECK (workspace_id = nodrail.current_workspace_id())`);
    await run(`CREATE POLICY member_scope ON ${on} AS RESTRICTIVE FOR SELECT
      TO nodrail_member_read
      USING (installation_id IN (SELECT id FROM nodrail.installations))`);
    await run(
      `GRANT SELECT, INSERT, UPDATE (lease_expires_at), DELETE ON ${on} TO nodrail_app`,
    );
    await run(`GRANT SELECT ON ${on} TO nodrail_member_read`);
    await run(`CREATE POLICY maintenance ON ${on}
      FOR ALL TO nodrail_maintenance USING (true) WITH CHECK (true)`);
    await run(
      `GRANT SELECT (id, lease_expires_at), DELETE ON ${on} TO nodrail_maintenance`,
    );
    await run(
      "GRANT UPDATE (started_at) ON nodrail.active_sessions TO nodrail_app",
    );
    // The sweep removes admission windows no run slot holds any more.
    await run(`CREATE POLICY maintenance_admission ON nodrail.budget_windows
      FOR ALL TO nodrail_maintenance
      USING (window_key LIKE 'active-runs:%')`);
    await run(
      "GRANT SELECT (id, workspace_id, window_key), DELETE ON nodrail.budget_windows TO nodrail_maintenance",
    );
    await run(
      "GRANT SELECT (window_id) ON nodrail.budget_reservations TO nodrail_maintenance",
    );
  }

  async down(runner: QueryRunner) {
    const run = (sql: string) => runner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(
      "REVOKE SELECT (window_id) ON nodrail.budget_reservations FROM nodrail_maintenance",
    );
    await run(
      "REVOKE SELECT (id, workspace_id, window_key), DELETE ON nodrail.budget_windows FROM nodrail_maintenance",
    );
    await run("DROP POLICY maintenance_admission ON nodrail.budget_windows");
    await run(
      "REVOKE UPDATE (started_at) ON nodrail.active_sessions FROM nodrail_app",
    );
    // Policies, grants and indexes go with the table.
    await run(
      `ALTER TABLE "nodrail"."active_dispatches" DROP CONSTRAINT "FK_b5dae7ad45c1d043860648abebc"`,
    );
    await run(`DROP INDEX "nodrail"."active_dispatches_by_value"`);
    await run(`DROP INDEX "nodrail"."active_dispatches_by_session"`);
    await run(`DROP TABLE "nodrail"."active_dispatches"`);
  }
}
