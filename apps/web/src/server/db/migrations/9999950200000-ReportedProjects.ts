import type { MigrationInterface, QueryRunner } from "typeorm";
import { briefly } from "../batched-migration";

/**
 * `reported_events_by_project`: whether the workspace has heard of a
 * project, and what it is called, found by the project's id. Usage
 * telemetry sent with a personal token names its project in a resource
 * attribute, and is kept with that project only when the workspace
 * already knows it; spend by repo names each project from its reports.
 */
export class ReportedProjects9999950200000 implements MigrationInterface {
  transaction = false;

  async up(runner: QueryRunner) {
    await briefly(runner, () =>
      runner.query(
        `CREATE INDEX IF NOT EXISTS "reported_events_by_project"
           ON "nodrail"."reported_events" ("workspace_id", "project_id")`,
      ),
    );
  }

  async down(runner: QueryRunner) {
    await briefly(runner, () =>
      runner.query(
        `DROP INDEX IF EXISTS "nodrail"."reported_events_by_project"`,
      ),
    );
  }
}
