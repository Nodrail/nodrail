import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * PR outcomes (M3): `pr_outcomes`, what happened to each merged pull
 * request as a CI job computed it with git (merged unmodified, reverted,
 * lines added and removed, lines changed again within the churn window),
 * counts and states only, and on `evidence_verifiers` the admin's switch
 * that lets a verifier's workflow send them. Row security as
 * `reported_events`; retention removes outcomes a year after the merge.
 * Going down drops the outcomes with the table and the switch with its
 * column; nothing else held them.
 */

export class PrOutcomes9999990000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(
      `CREATE TABLE "nodrail"."pr_outcomes" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "workspace_id" uuid NOT NULL, "environment_id" uuid NOT NULL, "verifier_id" uuid NOT NULL, "repository_id" text NOT NULL, "repository" text NOT NULL, "pr_number" integer NOT NULL, "head_branch" text NOT NULL, "base_branch" text NOT NULL, "merge_sha" text NOT NULL, "merged_at" TIMESTAMP WITH TIME ZONE NOT NULL, "merged_unmodified" boolean NOT NULL, "reverted" boolean NOT NULL, "reverted_at" TIMESTAMP WITH TIME ZONE, "lines_added" integer NOT NULL, "lines_removed" integer NOT NULL, "churn_window_days" integer NOT NULL DEFAULT '7', "churned_lines" integer, "run_key" text NOT NULL, "run_ref" text NOT NULL, "observed_at" TIMESTAMP WITH TIME ZONE NOT NULL, "received_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), CONSTRAINT "pr_outcomes_once" UNIQUE ("workspace_id", "environment_id", "repository_id", "pr_number"), CONSTRAINT "pr_outcomes_run" CHECK (length("run_key") BETWEEN 1 AND 200 AND "run_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "pr_outcomes_churn_window" CHECK ("churn_window_days" BETWEEN 1 AND 90), CONSTRAINT "pr_outcomes_lines" CHECK ("lines_added" >= 0 AND "lines_removed" >= 0 AND ("churned_lines" IS NULL OR "churned_lines" BETWEEN 0 AND "lines_added")), CONSTRAINT "pr_outcomes_reverted" CHECK ("reverted" OR "reverted_at" IS NULL), CONSTRAINT "pr_outcomes_merge_sha" CHECK ("merge_sha" ~ '^[0-9a-f]{40}$'), CONSTRAINT "pr_outcomes_branches" CHECK (length("head_branch") BETWEEN 1 AND 200 AND length("base_branch") BETWEEN 1 AND 200), CONSTRAINT "pr_outcomes_number" CHECK ("pr_number" > 0), CONSTRAINT "pr_outcomes_repository" CHECK ("repository_id" ~ '^[1-9][0-9]{0,19}$' AND length("repository") BETWEEN 3 AND 200), CONSTRAINT "PK_42be153088c0ebce1b09f68ead1" PRIMARY KEY ("id"))`,
    );
    await run(
      `CREATE INDEX "pr_outcomes_by_time" ON "nodrail"."pr_outcomes"  ("workspace_id", "environment_id", "merged_at") `,
    );
    await run(
      `CREATE INDEX "pr_outcomes_by_run" ON "nodrail"."pr_outcomes"  ("workspace_id", "environment_id", "run_ref") `,
    );
    await run(
      `ALTER TABLE "nodrail"."evidence_verifiers" ADD "accepts_outcomes" boolean NOT NULL DEFAULT false`,
    );
    await run(
      `ALTER TABLE "nodrail"."pr_outcomes" ADD CONSTRAINT "FK_a6db27b5f40f02bdbfa8a04a29a" FOREIGN KEY ("environment_id", "workspace_id") REFERENCES "nodrail"."environments"("id","workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await run(
      `ALTER TABLE "nodrail"."pr_outcomes" ADD CONSTRAINT "FK_d6898631637433f8560a9945297" FOREIGN KEY ("verifier_id", "workspace_id") REFERENCES "nodrail"."evidence_verifiers"("id","workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await run("ALTER TABLE nodrail.pr_outcomes ENABLE ROW LEVEL SECURITY");
    await run("ALTER TABLE nodrail.pr_outcomes FORCE ROW LEVEL SECURITY");
    await run(`
      CREATE POLICY tenant ON nodrail.pr_outcomes
        USING (workspace_id = nodrail.current_workspace_id())
        WITH CHECK (workspace_id = nodrail.current_workspace_id())
    `);
    // Added by ingest, replaced by a newer observation of the same PR.
    await run(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON nodrail.pr_outcomes TO nodrail_app",
    );
    await run("GRANT SELECT ON nodrail.pr_outcomes TO nodrail_member_read");
    // Retention removes outcomes a year after their merge, across workspaces.
    await run(`
      CREATE POLICY maintenance ON nodrail.pr_outcomes
        FOR ALL TO nodrail_maintenance USING (true) WITH CHECK (true)
    `);
    await run(
      "GRANT SELECT (id, merged_at), DELETE ON nodrail.pr_outcomes TO nodrail_maintenance",
    );
    // A verifier stays as it was made but for this one switch.
    await run(
      "GRANT UPDATE (accepts_outcomes) ON nodrail.evidence_verifiers TO nodrail_app",
    );
  }

  async down(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    // Its policies, grants, indexes and keys go with the table; the
    // column's grant with the column.
    await run(`DROP TABLE "nodrail"."pr_outcomes"`);
    await run(
      `ALTER TABLE "nodrail"."evidence_verifiers" DROP COLUMN "accepts_outcomes"`,
    );
  }
}
