import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Telemetry budgets (M2): a budget window can count one person's usage
 * (`across: person`, with its `user_id`), and reported run events widen to
 * every kind the hook records, budget events included (the same SQL M4
 * runs, so the result is the same whichever lands first).
 *
 * Telemetry budgets keep no reservations: their windows only say where a
 * budget counts. Every existing condition of the two window checks stays;
 * only `person` and its `user_id` are added.
 */
export class TelemetryBudgets9999980000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query("SET LOCAL lock_timeout = '5s'");
    await runner.query(`
      ALTER TABLE "nodrail"."budget_windows" ADD "user_id" uuid;
      ALTER TABLE "nodrail"."budget_windows" ADD CONSTRAINT "FK_19844f643094e7e7a7a316c8e3a" FOREIGN KEY ("workspace_id", "user_id") REFERENCES "nodrail"."workspace_memberships"("workspace_id","user_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
      ALTER TABLE "nodrail"."budget_windows" DROP CONSTRAINT "budget_windows_window";
      ALTER TABLE "nodrail"."budget_windows" ADD CONSTRAINT "budget_windows_window" CHECK (length("window_key") BETWEEN 1 AND 300 AND "per" IN ('step', 'run', 'day') AND "across" IN ('run', 'environment', 'person') AND ("per" = 'day') = ("day" IS NOT NULL) AND ("day" IS NULL) = ("timezone" IS NULL) AND ("day" IS NULL) = ("starts_at" IS NULL) AND ("starts_at" IS NULL) = ("ends_at" IS NULL) AND ("starts_at" IS NULL OR "ends_at" > "starts_at"));
      ALTER TABLE "nodrail"."budget_windows" DROP CONSTRAINT "budget_windows_scope";
      ALTER TABLE "nodrail"."budget_windows" ADD CONSTRAINT "budget_windows_scope" CHECK (("across" = 'run') = ("run_id" IS NOT NULL) AND ("across" = 'person') = ("user_id" IS NOT NULL) AND ("per" = 'step') = ("step_key" IS NOT NULL) AND ("run_key" IS NULL OR length("run_key") BETWEEN 1 AND 200) AND length("step_key") <= 200 AND "unit" ~ '^[a-z][a-z0-9_]{0,31}$');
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
    await runner.query("SET LOCAL lock_timeout = '5s'");
    // The wider run event check stays: M4 adds the identical one, and the
    // events already reported under it are kept, never deleted. Person
    // windows hold no reservations (telemetry budgets keep none), so they
    // go before the narrower checks return. Row security is lifted for the
    // owner only inside this transaction, so it sees every workspace's.
    await runner.query(`
      ALTER TABLE "nodrail"."budget_windows" NO FORCE ROW LEVEL SECURITY;
      DELETE FROM "nodrail"."budget_windows" WHERE "across" = 'person';
      ALTER TABLE "nodrail"."budget_windows" FORCE ROW LEVEL SECURITY;
      ALTER TABLE "nodrail"."budget_windows" DROP CONSTRAINT "budget_windows_scope";
      ALTER TABLE "nodrail"."budget_windows" ADD CONSTRAINT "budget_windows_scope" CHECK (("across" = 'run') = ("run_id" IS NOT NULL) AND ("per" = 'step') = ("step_key" IS NOT NULL) AND ("run_key" IS NULL OR length("run_key") BETWEEN 1 AND 200) AND length("step_key") <= 200 AND "unit" ~ '^[a-z][a-z0-9_]{0,31}$');
      ALTER TABLE "nodrail"."budget_windows" DROP CONSTRAINT "budget_windows_window";
      ALTER TABLE "nodrail"."budget_windows" ADD CONSTRAINT "budget_windows_window" CHECK (length("window_key") BETWEEN 1 AND 300 AND "per" IN ('step', 'run', 'day') AND "across" IN ('run', 'environment') AND ("per" = 'day') = ("day" IS NOT NULL) AND ("day" IS NULL) = ("timezone" IS NULL) AND ("day" IS NULL) = ("starts_at" IS NULL) AND ("starts_at" IS NULL) = ("ends_at" IS NULL) AND ("starts_at" IS NULL OR "ends_at" > "starts_at"));
      ALTER TABLE "nodrail"."budget_windows" DROP CONSTRAINT "FK_19844f643094e7e7a7a316c8e3a";
      ALTER TABLE "nodrail"."budget_windows" DROP COLUMN "user_id";
    `);
  }
}
