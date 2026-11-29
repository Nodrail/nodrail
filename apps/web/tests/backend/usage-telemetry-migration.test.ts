import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { UsageTelemetry9999950000000 } from "@/server/db/migrations/9999950000000-UsageTelemetry";
import { RunKeyRef9999950100000 } from "@/server/db/migrations/9999950100000-RunKeyRef";
import { ReportedProjects9999950200000 } from "@/server/db/migrations/9999950200000-ReportedProjects";
import {
  backendTestDatabase,
  revertMigrationsThrough,
  withMigrationScratch,
} from "../support/local-stack";

const keyRef = (key: string) =>
  createHash("sha256").update(key).digest("hex").slice(0, 32);

test("the telemetry migrations go down and up again: tables, scope, run key hashes and the project index", async () => {
  await withMigrationScratch(
    `${backendTestDatabase().database}_usage`,
    [
      UsageTelemetry9999950000000,
      RunKeyRef9999950100000,
      ReportedProjects9999950200000,
    ],
    async ({ owner, seed, ownerUrl }) => {
      const tables = async () =>
        (
          await seed.query(
            `SELECT table_name FROM information_schema.tables
             WHERE table_schema = 'nodrail'
               AND table_name IN ('usage_points', 'run_sessions')
             ORDER BY 1`,
          )
        ).map((row: { table_name: string }) => row.table_name);
      // Down through them, past any migration that came later.
      revertMigrationsThrough(ownerUrl, "UsageTelemetry");
      expect(await tables()).toEqual([]);
      expect(
        await seed.query(
          `SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'nodrail' AND table_name = 'runs' AND column_name = 'key_ref'`,
        ),
      ).toEqual([]);

      // Rows from before: a run and a credential with the old scopes.
      const [workspace, environment, installation, credential] = Array.from(
        { length: 4 },
        () => randomUUID(),
      );
      await seed.query("SET session_replication_role = replica");
      const runs = ["acme/app/feat-a", "session:9f"];
      for (const key of runs)
        await seed.query(
          `INSERT INTO nodrail.runs (workspace_id, environment_id, installation_id, key)
             VALUES ($1, $2, $3, $4)`,
          [workspace, environment, installation, key],
        );
      await seed.query(
        `INSERT INTO nodrail.installation_credentials
             (id, workspace_id, installation_id, public_prefix, secret_digest, scopes, created_by)
           VALUES ($1, $2, $3, 'abcdef012345', 'x', ARRAY['policy:read'], $4)`,
        [credential, workspace, installation, randomUUID()],
      );

      await owner.runMigrations();
      expect(await tables()).toEqual(["run_sessions", "usage_points"]);
      expect(
        await seed.query(
          "SELECT key, key_ref FROM nodrail.runs WHERE workspace_id = $1 ORDER BY key",
          [workspace],
        ),
      ).toEqual(runs.sort().map((key) => ({ key, key_ref: keyRef(key) })));
      const [scopes] = await seed.query(
        "SELECT scopes FROM nodrail.installation_credentials WHERE id = $1",
        [credential],
      );
      expect(scopes.scopes).toEqual(["policy:read", "telemetry:write"]);

      // The trigger keeps the hash with the key, on insert and on change;
      // made to fire here too, where the seed skips foreign keys.
      await seed.query(
        "ALTER TABLE nodrail.runs ENABLE ALWAYS TRIGGER runs_key_ref",
      );
      const [inserted] = await seed.query(
        `INSERT INTO nodrail.runs (workspace_id, environment_id, installation_id, key)
           VALUES ($1, $2, $3, 'later') RETURNING id, key_ref`,
        [workspace, environment, installation],
      );
      expect(inserted.key_ref).toBe(keyRef("later"));
      const [renamed] = await seed.query(
        "UPDATE nodrail.runs SET key = 'renamed' WHERE id = $1 RETURNING key_ref",
        [inserted.id],
      );
      expect(renamed[0].key_ref).toBe(keyRef("renamed"));

      // Projects are found by id in reports; down takes the index out.
      const projectIndex = () =>
        seed.query(
          `SELECT indexdef FROM pg_indexes
           WHERE schemaname = 'nodrail' AND indexname = 'reported_events_by_project'`,
        );
      expect(await projectIndex()).toEqual([
        {
          indexdef: expect.stringContaining("(workspace_id, project_id)"),
        },
      ]);
      await owner.undoLastMigration();
      expect(await projectIndex()).toEqual([]);

      // Down again takes the scope back, and only that.
      await owner.undoLastMigration();
      await owner.undoLastMigration();
      const [after] = await seed.query(
        "SELECT scopes FROM nodrail.installation_credentials WHERE id = $1",
        [credential],
      );
      expect(after.scopes).toEqual(["policy:read"]);
      await owner.runMigrations();
    },
  );
});
