import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Job runs (J3): `run_attempts`, each attempt of a declared job as its
 * runner said it started and ended, and on `evidence_verifiers` the
 * admin's switch that lets a job workflow's verifier send them.
 *
 * - An attempt, not a run, is the row: a run holds every attempt of every
 *   `nodrail job run` on its key, and each starts and ends on its own. It
 *   is found by the run's key in its environment (`run_attempts_by_run`),
 *   as PR outcomes are, since a workflow's attempt may come before its run
 *   has a row, or with none at all.
 * - A connected host reports with its credential (`installation_id`), a
 *   job workflow with its OIDC token (`verifier_id`, and the GitHub run
 *   from the token); `reporter_id` is whichever, so one reporter can't
 *   change another's attempt. The same event again is the same row.
 * - Only the job's name, trigger, runner, invocation and attempt, times,
 *   outcome, exit code and whom the outcome is from (`outcome_basis`):
 *   never the brief, the event, the environment or a secret. A
 *   workflow's outcome is GitHub's result for the job that ran the agent,
 *   or that job's own report when it agrees with GitHub's.
 * - Indexes serve the reads: a run's attempts by its key, a job's runs,
 *   and Insights' window by arrival, each within an environment.
 *
 * A new table and a constant-default column: nothing is backfilled.
 * Row security as `runs` for people who see some agents: an attempt
 * a host reported only with its installation; one a workflow sent with the
 * workspace, as PR outcomes. Retention removes attempts after a year, like
 * runs. Going down drops the attempts with the table and the switch with
 * its column; nothing else held them.
 */
export class JobAttempts9999997600000 implements MigrationInterface {
  async up(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(
      `CREATE TABLE "nodrail"."run_attempts" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "workspace_id" uuid NOT NULL, "environment_id" uuid NOT NULL, "run_key" text NOT NULL, "installation_id" uuid, "verifier_id" uuid, "reporter_id" uuid NOT NULL, "job" text NOT NULL, "trigger" text NOT NULL, "runner" text NOT NULL, "invocation" text NOT NULL, "attempt" integer NOT NULL, "started_at" TIMESTAMP WITH TIME ZONE, "deadline_at" TIMESTAMP WITH TIME ZONE, "finished_at" TIMESTAMP WITH TIME ZONE, "outcome" text, "exit_code" integer, "outcome_basis" text, "github_repository" text, "github_run_id" text, "github_run_attempt" integer, "received_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), CONSTRAINT "run_attempts_once" UNIQUE ("workspace_id", "environment_id", "reporter_id", "run_key", "invocation", "attempt"), CONSTRAINT "run_attempts_github" CHECK (("github_run_id" IS NULL) = ("github_repository" IS NULL) AND ("github_run_id" IS NULL) = ("github_run_attempt" IS NULL) AND ("github_run_id" IS NULL OR ("verifier_id" IS NOT NULL AND "github_run_id" ~ '^[0-9]{1,20}$' AND "github_run_attempt" BETWEEN 1 AND 99999 AND "github_repository" ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'))), CONSTRAINT "run_attempts_basis" CHECK (("outcome" IS NULL) = ("outcome_basis" IS NULL) AND ("outcome_basis" IS NULL OR "outcome_basis" IN ('runner', 'github', 'hint')) AND ("outcome_basis" IS NULL OR ("outcome_basis" = 'runner') = ("verifier_id" IS NULL))), CONSTRAINT "run_attempts_outcome" CHECK (("finished_at" IS NULL) = ("outcome" IS NULL) AND ("exit_code" IS NULL OR "finished_at" IS NOT NULL) AND ("outcome" IS NULL OR "outcome" IN ('succeeded', 'failed', 'timed_out', 'stopped', 'refused', 'not_started'))), CONSTRAINT "run_attempts_event" CHECK (("started_at" IS NOT NULL OR "finished_at" IS NOT NULL) AND ("deadline_at" IS NULL OR "started_at" IS NOT NULL)), CONSTRAINT "run_attempts_reporter" CHECK (num_nonnulls("installation_id", "verifier_id") = 1 AND "reporter_id" = COALESCE("installation_id", "verifier_id")), CONSTRAINT "run_attempts_attempt" CHECK ("attempt" BETWEEN 1 AND 10), CONSTRAINT "run_attempts_invocation" CHECK ("invocation" ~ '^[0-9a-f]{8}$'), CONSTRAINT "run_attempts_runner" CHECK ("runner" IN ('local', 'github-actions', 'command')), CONSTRAINT "run_attempts_trigger" CHECK ("trigger" IN ('manual', 'github', 'schedule')), CONSTRAINT "run_attempts_job" CHECK ("job" ~ '^[a-z0-9][a-z0-9-]{0,62}$'), CONSTRAINT "run_attempts_run_key" CHECK (length("run_key") BETWEEN 1 AND 200), CONSTRAINT "PK_fef77f0010cfec4faca71f66eb6" PRIMARY KEY ("id"))`,
    );
    await run(
      `CREATE INDEX "run_attempts_by_arrival" ON "nodrail"."run_attempts"  ("workspace_id", "environment_id", "received_at") `,
    );
    await run(
      `CREATE INDEX "run_attempts_by_job" ON "nodrail"."run_attempts"  ("workspace_id", "environment_id", "job", "run_key") `,
    );
    await run(
      `CREATE INDEX "run_attempts_by_run" ON "nodrail"."run_attempts"  ("workspace_id", "environment_id", "run_key") `,
    );
    await run(
      `ALTER TABLE "nodrail"."evidence_verifiers" ADD "accepts_runs" boolean NOT NULL DEFAULT false`,
    );
    await run(
      `ALTER TABLE "nodrail"."run_attempts" ADD CONSTRAINT "FK_39e11fa7f006cb8902c0ce8ecf2" FOREIGN KEY ("environment_id", "workspace_id") REFERENCES "nodrail"."environments"("id","workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await run(
      `ALTER TABLE "nodrail"."run_attempts" ADD CONSTRAINT "FK_a49d1c80955cbde7a2cfa70e399" FOREIGN KEY ("installation_id", "workspace_id") REFERENCES "nodrail"."installations"("id","workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await run(
      `ALTER TABLE "nodrail"."run_attempts" ADD CONSTRAINT "FK_0af41d820fda6d973fb3bd6a60d" FOREIGN KEY ("verifier_id", "workspace_id") REFERENCES "nodrail"."evidence_verifiers"("id","workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    const on = "nodrail.run_attempts";
    await run(`ALTER TABLE ${on} ENABLE ROW LEVEL SECURITY`);
    await run(`ALTER TABLE ${on} FORCE ROW LEVEL SECURITY`);
    await run(`CREATE POLICY tenant ON ${on}
      USING (workspace_id = nodrail.current_workspace_id())
      WITH CHECK (workspace_id = nodrail.current_workspace_id())`);
    await run(`CREATE POLICY member_scope ON ${on} AS RESTRICTIVE FOR SELECT
      TO nodrail_member_read
      USING (installation_id IS NULL
             OR installation_id IN (SELECT id FROM nodrail.installations))`);
    // Added by a start or an end; the other fills in what it says.
    await run(
      `GRANT SELECT, INSERT, UPDATE (started_at, deadline_at, finished_at, outcome, exit_code, outcome_basis) ON ${on} TO nodrail_app`,
    );
    await run(`GRANT SELECT ON ${on} TO nodrail_member_read`);
    // Retention removes attempts a year after they came, across workspaces.
    await run(`CREATE POLICY maintenance ON ${on}
      FOR ALL TO nodrail_maintenance USING (true) WITH CHECK (true)`);
    await run(
      `GRANT SELECT (id, received_at), DELETE ON ${on} TO nodrail_maintenance`,
    );
    // A verifier stays as it was made but for its switches.
    await run(
      "GRANT UPDATE (accepts_runs) ON nodrail.evidence_verifiers TO nodrail_app",
    );
  }

  async down(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    // Its policies, grants, indexes and keys go with the table; the
    // column's grant with the column.
    await run(`DROP TABLE "nodrail"."run_attempts"`);
    await run(
      `ALTER TABLE "nodrail"."evidence_verifiers" DROP COLUMN "accepts_runs"`,
    );
  }
}
