import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Measured usage from the agents' own telemetry (M1): `usage_points`, one
 * row per kept data point and measure, and `run_sessions`, which session
 * worked in which run, both by hashes only. Row security as
 * `reported_events`: each workspace sees its own, retention removes rows
 * across workspaces. Every existing host credential also gets
 * `telemetry:write`, as DataPlaneScopes did for the data plane; going down
 * takes exactly that away again.
 */

const SCOPE = "'telemetry:write'";

export class UsageTelemetry9999950000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(
      `CREATE TABLE "nodrail"."usage_points" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "workspace_id" uuid NOT NULL, "environment_id" uuid NOT NULL, "installation_id" uuid, "agent_id" uuid, "user_id" uuid, "project_id" uuid, "session_ref" text NOT NULL, "run_ref" text, "host" text NOT NULL, "signal" text NOT NULL, "source" text NOT NULL, "model" text, "agent_scope" text, "agent_name" text, "token_type" text, "tokens" bigint, "cost_usd" numeric(20,10), "temporality" text NOT NULL, "window_start" TIMESTAMP WITH TIME ZONE NOT NULL, "window_end" TIMESTAMP WITH TIME ZONE NOT NULL, "point_key" text NOT NULL, "received_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), CONSTRAINT "usage_points_once" UNIQUE ("workspace_id", "point_key"), CONSTRAINT "usage_points_key" CHECK ("point_key" ~ '^[0-9a-f]{64}$'), CONSTRAINT "usage_points_window" CHECK ("window_end" >= "window_start"), CONSTRAINT "usage_points_temporality" CHECK ("temporality" IN ('delta', 'cumulative', 'event')), CONSTRAINT "usage_points_measure" CHECK (("tokens" IS NULL) <> ("cost_usd" IS NULL) AND ("token_type" IS NULL) = ("tokens" IS NULL)), CONSTRAINT "usage_points_cost" CHECK ("cost_usd" IS NULL OR "cost_usd" >= 0), CONSTRAINT "usage_points_tokens" CHECK ("tokens" IS NULL OR "tokens" >= 0), CONSTRAINT "usage_points_token_type" CHECK ("token_type" IS NULL OR "token_type" IN ('input', 'output', 'cacheRead', 'cacheCreation')), CONSTRAINT "usage_points_agent_name" CHECK ("agent_name" IS NULL OR "agent_name" ~ '^[a-z0-9][a-z0-9_:-]{0,62}$'), CONSTRAINT "usage_points_agent_scope" CHECK ("agent_scope" IS NULL OR "agent_scope" IN ('main', 'subagent', 'auxiliary')), CONSTRAINT "usage_points_model" CHECK ("model" IS NULL OR "model" ~ '^[A-Za-z0-9._:/@\\[\\]-]{1,100}$'), CONSTRAINT "usage_points_source" CHECK ("source" IN ('claude_code.cost.usage', 'claude_code.token.usage', 'claude_code.api_request', 'codex.sse_event')), CONSTRAINT "usage_points_signal" CHECK ("signal" IN ('metric', 'log')), CONSTRAINT "usage_points_host" CHECK ("host" IN ('claude-code', 'codex')), CONSTRAINT "usage_points_run" CHECK ("run_ref" IS NULL OR "run_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "usage_points_session" CHECK ("session_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "PK_1eb2c47792455b08deab3e38c76" PRIMARY KEY ("id"))`,
    );
    await run(
      `CREATE INDEX "usage_points_by_person" ON "nodrail"."usage_points"  ("workspace_id", "user_id", "window_end") `,
    );
    await run(
      `CREATE INDEX "usage_points_by_time" ON "nodrail"."usage_points"  ("workspace_id", "environment_id", "window_end") `,
    );
    await run(
      `CREATE INDEX "usage_points_by_session" ON "nodrail"."usage_points"  ("workspace_id", "environment_id", "session_ref") `,
    );
    await run(
      `CREATE INDEX "usage_points_by_run" ON "nodrail"."usage_points"  ("workspace_id", "environment_id", "run_ref") `,
    );
    await run(
      `CREATE TABLE "nodrail"."run_sessions" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "workspace_id" uuid NOT NULL, "environment_id" uuid NOT NULL, "installation_id" uuid, "user_id" uuid, "project_id" uuid, "run_ref" text NOT NULL, "run_id" uuid, "session_ref" text NOT NULL, "first_seen_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), "last_seen_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), CONSTRAINT "run_sessions_once" UNIQUE ("workspace_id", "environment_id", "session_ref", "run_ref"), CONSTRAINT "run_sessions_seen" CHECK ("last_seen_at" >= "first_seen_at"), CONSTRAINT "run_sessions_run" CHECK ("run_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "run_sessions_session" CHECK ("session_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "PK_81f7861032f4e25454daa4e01e4" PRIMARY KEY ("id"))`,
    );
    await run(
      `CREATE INDEX "run_sessions_by_run" ON "nodrail"."run_sessions"  ("workspace_id", "environment_id", "run_ref") `,
    );
    await run(
      `CREATE INDEX "run_sessions_by_session" ON "nodrail"."run_sessions"  ("workspace_id", "environment_id", "session_ref") `,
    );
    await run(
      `ALTER TABLE "nodrail"."usage_points" ADD CONSTRAINT "FK_b89714cc84ff401d220890fe793" FOREIGN KEY ("environment_id", "workspace_id") REFERENCES "nodrail"."environments"("id","workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await run(
      `ALTER TABLE "nodrail"."usage_points" ADD CONSTRAINT "FK_494e8c90133775ddf0f3bffbffa" FOREIGN KEY ("installation_id", "workspace_id") REFERENCES "nodrail"."installations"("id","workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await run(
      `ALTER TABLE "nodrail"."usage_points" ADD CONSTRAINT "FK_d62f80fd83c7318a3db2e477328" FOREIGN KEY ("agent_id", "workspace_id") REFERENCES "nodrail"."agents"("id","workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await run(
      `ALTER TABLE "nodrail"."usage_points" ADD CONSTRAINT "FK_1825733bef03b15a5aba5bd6a10" FOREIGN KEY ("workspace_id", "user_id") REFERENCES "nodrail"."workspace_memberships"("workspace_id","user_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await run(
      `ALTER TABLE "nodrail"."run_sessions" ADD CONSTRAINT "FK_a6b19ddf035f8acc7d5a4a1ce6a" FOREIGN KEY ("environment_id", "workspace_id") REFERENCES "nodrail"."environments"("id","workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await run(
      `ALTER TABLE "nodrail"."run_sessions" ADD CONSTRAINT "FK_9fadbf6e73d0f0ec013f031e8f9" FOREIGN KEY ("installation_id", "workspace_id") REFERENCES "nodrail"."installations"("id","workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await run(
      `ALTER TABLE "nodrail"."run_sessions" ADD CONSTRAINT "FK_e5a589c6e6f61c78f5c1abd665e" FOREIGN KEY ("workspace_id", "user_id") REFERENCES "nodrail"."workspace_memberships"("workspace_id","user_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    for (const [table, retention] of [
      ["usage_points", "id, window_end"],
      ["run_sessions", "id, last_seen_at"],
    ] as const) {
      await run(`ALTER TABLE nodrail.${table} ENABLE ROW LEVEL SECURITY`);
      await run(`ALTER TABLE nodrail.${table} FORCE ROW LEVEL SECURITY`);
      await run(`
        CREATE POLICY tenant ON nodrail.${table}
          USING (workspace_id = nodrail.current_workspace_id())
          WITH CHECK (workspace_id = nodrail.current_workspace_id())
      `);
      // Added by ingest, joined to runs later, removed with their person.
      await run(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON nodrail.${table} TO nodrail_app`,
      );
      await run(`GRANT SELECT ON nodrail.${table} TO nodrail_member_read`);
      // Retention removes rows a year old, across workspaces.
      await run(`
        CREATE POLICY maintenance ON nodrail.${table}
          FOR ALL TO nodrail_maintenance USING (true) WITH CHECK (true)
      `);
      await run(
        `GRANT SELECT (${retention}), DELETE ON nodrail.${table} TO nodrail_maintenance`,
      );
    }
    await run(
      `UPDATE nodrail.installation_credentials
       SET scopes = array_append(scopes, ${SCOPE})
       WHERE NOT (${SCOPE} = ANY (scopes))`,
    );
  }

  async down(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(
      `UPDATE nodrail.installation_credentials
       SET scopes = array_remove(scopes, ${SCOPE})`,
    );
    // Their policies, grants, indexes and keys go with the tables.
    await run(`DROP TABLE "nodrail"."run_sessions"`);
    await run(`DROP TABLE "nodrail"."usage_points"`);
  }
}
