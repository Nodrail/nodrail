import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A person's telemetry budget windows (`across: person`) leave with them.
 * Removing or erasing a member deletes the windows that name them, as it
 * deletes their usage and sessions. Budget windows are otherwise only ever
 * added, so the app may delete a person's window and nothing else: a
 * restrictive policy limits its deletes to `across = 'person'`. Those
 * windows hold no reservations (telemetry budgets keep none), and the
 * reservations' foreign key would refuse the delete anyway if one did.
 */
export class PersonWindowErasure9999980100000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query("SET LOCAL lock_timeout = '5s'");
    await runner.query(`
      CREATE POLICY person_erasure ON nodrail.budget_windows
        AS RESTRICTIVE FOR DELETE TO nodrail_app
        USING ("across" = 'person');
      GRANT DELETE ON nodrail.budget_windows TO nodrail_app;
    `);
  }

  async down(runner: QueryRunner) {
    await runner.query("SET LOCAL lock_timeout = '5s'");
    await runner.query(`
      REVOKE DELETE ON nodrail.budget_windows FROM nodrail_app;
      DROP POLICY person_erasure ON nodrail.budget_windows;
    `);
  }
}
