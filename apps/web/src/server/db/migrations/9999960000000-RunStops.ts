import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A kill switch for runs (M4): a run stopped by a person or a loop guard,
 * with its reason, and a free-text reason for an agent's pause. Reported run
 * events widen to every kind the hook records (the same SQL M2 runs, so the
 * result is the same whichever lands first).
 */
export class RunStops9999960000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`
      ALTER TABLE "nodrail"."runs" ADD "stopped_at" TIMESTAMP WITH TIME ZONE;
      ALTER TABLE "nodrail"."runs" ADD "stopped_by" uuid;
      ALTER TABLE "nodrail"."runs" ADD "stop_reason" text;
      ALTER TABLE "nodrail"."runs" ADD "stopped_by_guard" text;
      ALTER TABLE "nodrail"."runs" ADD CONSTRAINT "runs_stopped_by_guard" CHECK ("stopped_by_guard" ~ '^[a-z0-9][a-z0-9_-]{0,62}$');
      ALTER TABLE "nodrail"."runs" ADD CONSTRAINT "runs_stop_reason" CHECK (length("stop_reason") BETWEEN 1 AND 500);
      ALTER TABLE "nodrail"."runs" ADD CONSTRAINT "runs_stop" CHECK (("stopped_at" IS NULL) = ("stop_reason" IS NULL) AND ("stopped_by" IS NULL OR "stopped_by_guard" IS NULL));
      ALTER TABLE "nodrail"."runs" ADD CONSTRAINT "FK_abe35ec63de94c3441d8d7e5794" FOREIGN KEY ("workspace_id", "stopped_by") REFERENCES "nodrail"."workspace_memberships"("workspace_id","user_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
      CREATE INDEX "runs_stopped" ON "nodrail"."runs" ("workspace_id", "environment_id") WHERE "stopped_at" IS NOT NULL;
      GRANT UPDATE ("stopped_at", "stopped_by", "stop_reason", "stopped_by_guard") ON "nodrail"."runs" TO nodrail_app;

      ALTER TABLE "nodrail"."agents" ADD "pause_reason" text;
      ALTER TABLE "nodrail"."agents" ADD CONSTRAINT "agents_pause_reason" CHECK ("pause_reason" IS NULL OR ("access_status" = 'paused' AND length("pause_reason") BETWEEN 1 AND 500));
      GRANT UPDATE ("pause_reason") ON "nodrail"."agents" TO nodrail_app;
    `);
    await runner.query(`
      ALTER TABLE nodrail.reported_events DROP CONSTRAINT reported_events_run_event;
      ALTER TABLE nodrail.reported_events ADD CONSTRAINT reported_events_run_event CHECK (
        ("kind" = 'run.event') = ("run_event" IS NOT NULL AND "run" IS NOT NULL)
        AND ("run_event" IS NULL OR "run_event" IN ('step.started', 'step.finished', 'action',
          'connection.call', 'budget.reserved', 'budget.settled', 'budget.measured',
          'action.result', 'run.stopped', 'run.resumed'))) NOT VALID;
      ALTER TABLE nodrail.reported_events VALIDATE CONSTRAINT reported_events_run_event;
    `);
  }

  async down(runner: QueryRunner) {
    // Events already reported under the wider list are kept: the narrow
    // check holds for new ones only, and nothing reported is deleted.
    await runner.query(`
      ALTER TABLE nodrail.reported_events DROP CONSTRAINT reported_events_run_event;
      ALTER TABLE nodrail.reported_events ADD CONSTRAINT reported_events_run_event CHECK (("kind" = 'run.event') = ("run_event" IS NOT NULL AND "run" IS NOT NULL) AND ("run_event" IS NULL OR "run_event" IN ('step.started', 'step.finished', 'action'))) NOT VALID;
    `);
    await runner.query(`
      ALTER TABLE "nodrail"."agents" DROP CONSTRAINT "agents_pause_reason";
      ALTER TABLE "nodrail"."agents" DROP COLUMN "pause_reason";
      DROP INDEX "nodrail"."runs_stopped";
      ALTER TABLE "nodrail"."runs" DROP CONSTRAINT "FK_abe35ec63de94c3441d8d7e5794";
      ALTER TABLE "nodrail"."runs" DROP CONSTRAINT "runs_stop";
      ALTER TABLE "nodrail"."runs" DROP CONSTRAINT "runs_stop_reason";
      ALTER TABLE "nodrail"."runs" DROP CONSTRAINT "runs_stopped_by_guard";
      ALTER TABLE "nodrail"."runs" DROP COLUMN "stopped_by_guard";
      ALTER TABLE "nodrail"."runs" DROP COLUMN "stop_reason";
      ALTER TABLE "nodrail"."runs" DROP COLUMN "stopped_by";
      ALTER TABLE "nodrail"."runs" DROP COLUMN "stopped_at";
    `);
  }
}
