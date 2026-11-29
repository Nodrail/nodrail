import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * The coordination sweep flags a session idle only when it also stopped
 * spending tokens, as agent telemetry measured them (M6 wires measured spend
 * into idleness). The sweep runs as the maintenance role, across
 * workspaces, so it reads the columns that question needs: which session a
 * point is, its signal (so events and counters are never counted twice,
 * effectiveUsage), its token count and its temporality. Retention already
 * reads `id` and `window_end`. No model, cost, person or run is granted.
 */
const COLUMNS =
  "workspace_id, environment_id, session_ref, signal, tokens, temporality";

export class IdleSpend9999996000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner) {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(
      `GRANT SELECT (${COLUMNS}) ON nodrail.usage_points TO nodrail_maintenance`,
    );
  }

  async down(queryRunner: QueryRunner) {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(
      `REVOKE SELECT (${COLUMNS}) ON nodrail.usage_points FROM nodrail_maintenance`,
    );
  }
}
