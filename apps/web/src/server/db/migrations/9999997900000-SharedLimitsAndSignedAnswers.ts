import type { MigrationInterface, QueryRunner } from "typeorm";
import { briefly } from "../batched-migration";

/**
 * What shared limits, evidence by key and signed answers are stored in,
 * added before anything uses it: the server that runs today reads and
 * writes as it did, and this one makes no decision from any of it yet.
 *
 * - `active_calls`: each tool call a run limit counts (`count: calls`),
 *   from its access check until it ends or its lease runs out, at most a
 *   day after it started. Limit ids and digests only, never what it ran.
 * - `unanswered_calls`: each call a hook let by while the server couldn't
 *   answer, as it told afterwards. Tool, operation, time and entry ids.
 * - `workspace_signing_keys`: the key a workspace's "neither stopped nor
 *   paused" answers are signed with. The private half is sealed, read by
 *   the application role alone and cleared when the key is retired; people's
 *   reads see the public half. One key signs, and one at most is pending:
 *   published, so projects pin it before it takes over.
 * - Evidence about a key, beside evidence about a revision: an event has the
 *   key's name and its value's digest instead of a revision
 *   (`contract_events`), a published binding names the key, and a
 *   requirement its key, age and count. Only a verifier's event may.
 *
 * `contract_events` is busy, so nothing holds a strong lock on it for longer
 * than a catalog change: nullable columns, a check that only allows more,
 * added `NOT VALID` and validated after under a lock that lets writes go
 * on, and an index built concurrently. The new tables come last, in one
 * transaction, so a migration that stopped halfway runs again.
 *
 * A rollback is the older server on this schema, which it reads and writes
 * as it did. Going down is for a maintenance window: TypeORM runs it in one
 * transaction, so each table it changes is locked until the end. It drops
 * the tables and columns, with evidence about a key and the bindings and
 * requirements that read it, which the older schema has no place for, and
 * leaves the older check on `contract_events` not validated, so the table
 * isn't read through under that lock. The new tables go last: dropping one
 * locks `installations` or `workspaces`, which every request reads.
 */
const SUBJECT = {
  down: `("subject_revision" IS NULL) = ("subject_source" IS NULL) AND ("subject_revision" IS NULL OR "subject_revision" ~ '^([0-9a-f]{40}|[0-9a-f]{64}|sha256:[0-9a-f]{64})$') AND ("subject_source" IS NULL OR "subject_source" IN ('runtime-observed', 'externally-verified'))`,
  up: `("subject_revision" IS NULL AND "subject_key" IS NULL) = ("subject_source" IS NULL) AND ("subject_revision" IS NULL OR "subject_key" IS NULL) AND ("subject_key" IS NULL) = ("subject_value_digest" IS NULL) AND ("subject_key" IS NULL OR ("verifier_id" IS NOT NULL AND "subject_key" ~ '^[a-z][a-z0-9_]{0,31}$' AND "subject_value_digest" ~ '^[0-9a-f]{64}$')) AND ("subject_revision" IS NULL OR "subject_revision" ~ '^([0-9a-f]{40}|[0-9a-f]{64}|sha256:[0-9a-f]{64})$') AND ("subject_source" IS NULL OR "subject_source" IN ('runtime-observed', 'externally-verified'))`,
};

const BOUND = `"workspace_revision" ~ '^[0-9a-f]{64}$' AND "evidence" ~ '^[a-z][a-z0-9-]{0,62}$' AND "contract_digest" ~ '^sha256:[0-9a-f]{64}$' AND cardinality("verifiers") <= 10`;
const BINDING = {
  down: `${BOUND} AND "subject" IN ('revision', 'none')`,
  up: `${BOUND} AND "subject" IN ('revision', 'none', 'key') AND ("subject" = 'key') = ("subject_key" IS NOT NULL) AND ("subject_key" IS NULL OR "subject_key" ~ '^[a-z][a-z0-9_]{0,31}$')`,
};
const HISTORY = `("subject_key" IS NULL OR "subject_key" ~ '^[a-z][a-z0-9_]{0,31}$') AND ("max_age_seconds" IS NULL OR "max_age_seconds" BETWEEN 60 AND 863913600) AND ("min_count" IS NULL OR "min_count" BETWEEN 1 AND 20)`;

/**
 * A requirement with a key, an age or a count: without them it would ask
 * for less than its policy does, so going down removes it, and its gate,
 * with no answer, holds.
 */
const HISTORICAL =
  "subject_key IS NOT NULL OR max_age_seconds IS NOT NULL OR min_count IS NOT NULL";

/** Columns and the one check each existing table gains or widens. */
const COLUMNS = [
  {
    table: "contract_events",
    columns: ["subject_key text", "subject_value_digest text"],
    check: "contract_events_subject",
    rule: SUBJECT.up,
  },
  {
    table: "evidence_bindings",
    columns: ["subject_key text"],
    check: "evidence_bindings_values",
    rule: BINDING.up,
  },
  {
    table: "evidence_requirements",
    columns: [
      "subject_key text",
      "max_age_seconds integer",
      "min_count integer",
    ],
    check: "evidence_requirements_history",
    rule: HISTORY,
  },
] as const;

/** The new tables with their indexes and keys, as TypeORM writes them. */
const TABLES = [
  `CREATE TABLE "nodrail"."active_calls" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "workspace_id" uuid NOT NULL, "environment_id" uuid NOT NULL, "installation_id" uuid NOT NULL, "agent_id" uuid NOT NULL, "project_id" uuid, "limit_id" text NOT NULL, "value_digest" text NOT NULL, "call_digest" text NOT NULL, "session_ref" text NOT NULL, "subagent_ref" text, "run_ref" text NOT NULL, "run_id" uuid, "started_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), "lease_expires_at" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "active_calls_once" UNIQUE ("workspace_id", "installation_id", "call_digest", "limit_id"), CONSTRAINT "active_calls_times" CHECK ("lease_expires_at" > "started_at" AND "lease_expires_at" <= "started_at" + interval '24 hours'), CONSTRAINT "active_calls_limit" CHECK ("limit_id" ~ '^[a-z0-9][a-z0-9_-]{0,62}$'), CONSTRAINT "active_calls_digests" CHECK ("value_digest" ~ '^[0-9a-f]{64}$' AND "call_digest" ~ '^[0-9a-f]{64}$'), CONSTRAINT "active_calls_subagent_ref" CHECK ("subagent_ref" IS NULL OR "subagent_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "active_calls_run_ref" CHECK ("run_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "active_calls_session_ref" CHECK ("session_ref" ~ '^[0-9a-f]{32}$'), CONSTRAINT "PK_3576fdc4acbe925d7febdcc49a6" PRIMARY KEY ("id"))`,
  `CREATE INDEX "active_calls_by_session" ON "nodrail"."active_calls"  ("workspace_id", "installation_id", "session_ref")`,
  `CREATE INDEX "active_calls_by_value" ON "nodrail"."active_calls"  ("workspace_id", "environment_id", "limit_id", "value_digest", "lease_expires_at")`,
  `ALTER TABLE "nodrail"."active_calls" ADD CONSTRAINT "FK_7fbf1e6158aa046a60dc499c93d" FOREIGN KEY ("installation_id", "workspace_id", "agent_id", "environment_id") REFERENCES "nodrail"."installations"("id","workspace_id","agent_id","environment_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
  `CREATE TABLE "nodrail"."unanswered_calls" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "workspace_id" uuid NOT NULL, "environment_id" uuid NOT NULL, "installation_id" uuid NOT NULL, "agent_id" uuid NOT NULL, "project_id" uuid, "run_ref" text NOT NULL, "run_id" uuid, "event_digest" text NOT NULL, "tool" text NOT NULL, "operation" text NOT NULL, "entries" jsonb NOT NULL DEFAULT '[]', "occurred_at" TIMESTAMP WITH TIME ZONE NOT NULL, "received_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), CONSTRAINT "unanswered_calls_once" UNIQUE ("workspace_id", "installation_id", "event_digest"), CONSTRAINT "unanswered_calls_entries" CHECK (jsonb_typeof("entries") = 'array' AND jsonb_array_length("entries") <= 200 AND NOT jsonb_path_exists("entries", 'strict $[*] ? (@.type() != "string" || !(@ like_regex "^[a-z0-9][a-z0-9_.-]{0,127}$"))')), CONSTRAINT "unanswered_calls_call" CHECK ("tool" ~ '^[a-z0-9_-]{1,64}$' AND "operation" ~ '^[a-z0-9_.-]{1,128}$'), CONSTRAINT "unanswered_calls_refs" CHECK ("run_ref" ~ '^[0-9a-f]{32}$' AND "event_digest" ~ '^[0-9a-f]{64}$'), CONSTRAINT "PK_8bd7c70d4cd08d3a9fa95fd6d5f" PRIMARY KEY ("id"))`,
  `CREATE INDEX "unanswered_calls_by_receipt" ON "nodrail"."unanswered_calls"  ("received_at")`,
  `CREATE INDEX "unanswered_calls_by_run" ON "nodrail"."unanswered_calls"  ("workspace_id", "environment_id", "run_ref")`,
  `ALTER TABLE "nodrail"."unanswered_calls" ADD CONSTRAINT "FK_8336d09dcd6b57de42125bbd822" FOREIGN KEY ("installation_id", "workspace_id", "agent_id", "environment_id") REFERENCES "nodrail"."installations"("id","workspace_id","agent_id","environment_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
  `CREATE TABLE "nodrail"."workspace_signing_keys" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "workspace_id" uuid NOT NULL, "public_key" text NOT NULL, "secret_sealed" text, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), "activated_at" TIMESTAMP WITH TIME ZONE, "retired_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "workspace_signing_keys_secret" CHECK (("retired_at" IS NULL) = ("secret_sealed" IS NOT NULL) AND ("secret_sealed" IS NULL OR (length("secret_sealed") <= 1000 AND "secret_sealed" ~ '^v[0-9]+:[0-9a-f]{8}:[A-Za-z0-9_-]+$'))), CONSTRAINT "workspace_signing_keys_public" CHECK ("public_key" ~ '^[A-Za-z0-9_-]{43}$'), CONSTRAINT "PK_23ef2202297f5dd48632dda1480" PRIMARY KEY ("id"))`,
  `CREATE UNIQUE INDEX "workspace_signing_keys_pending" ON "nodrail"."workspace_signing_keys"  ("workspace_id") WHERE "activated_at" IS NULL AND "retired_at" IS NULL`,
  `CREATE UNIQUE INDEX "workspace_signing_keys_signing" ON "nodrail"."workspace_signing_keys"  ("workspace_id") WHERE "activated_at" IS NOT NULL AND "retired_at" IS NULL`,
  `ALTER TABLE "nodrail"."workspace_signing_keys" ADD CONSTRAINT "FK_facb059c86c2c1bc0d441312fe0" FOREIGN KEY ("workspace_id") REFERENCES "nodrail"."workspaces"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
];

const BY_INSTALLATION = ["active_calls", "unanswered_calls"] as const;
const NEW = [...BY_INSTALLATION, "workspace_signing_keys"] as const;

/** Row security, then each role's least: what it reads, writes or removes. */
async function secure(run: (sql: string) => Promise<unknown>) {
  for (const table of NEW) {
    const on = `nodrail.${table}`;
    await run(`ALTER TABLE ${on} ENABLE ROW LEVEL SECURITY`);
    await run(`ALTER TABLE ${on} FORCE ROW LEVEL SECURITY`);
    await run(`CREATE POLICY tenant ON ${on}
      USING (workspace_id = nodrail.current_workspace_id())
      WITH CHECK (workspace_id = nodrail.current_workspace_id())`);
  }
  for (const table of BY_INSTALLATION) {
    const on = `nodrail.${table}`;
    // People who see some agents see only their installations' rows.
    await run(`CREATE POLICY member_scope ON ${on} AS RESTRICTIVE FOR SELECT
      TO nodrail_member_read
      USING (installation_id IN (SELECT id FROM nodrail.installations))`);
    await run(`CREATE POLICY maintenance ON ${on}
      FOR ALL TO nodrail_maintenance USING (true) WITH CHECK (true)`);
  }
  // A call's place is taken, held longer or given back. Its check bounds how
  // long from `started_at`, which only the database's clock sets.
  await run(
    "GRANT SELECT, INSERT (id, workspace_id, environment_id, installation_id, agent_id, project_id, limit_id, value_digest, call_digest, session_ref, subagent_ref, run_ref, run_id, lease_expires_at), UPDATE (lease_expires_at), DELETE ON nodrail.active_calls TO nodrail_app",
  );
  // Not the digests, of a value or a call, which can be guessed at.
  await run(
    "GRANT SELECT (id, workspace_id, environment_id, installation_id, agent_id, project_id, limit_id, session_ref, subagent_ref, run_ref, run_id, started_at, lease_expires_at) ON nodrail.active_calls TO nodrail_member_read",
  );
  await run(
    "GRANT SELECT (id, lease_expires_at), DELETE ON nodrail.active_calls TO nodrail_maintenance",
  );
  // A record is kept as it came, until retention removes it, by the time the
  // database's clock gave it in `received_at`.
  await run(
    "GRANT SELECT, INSERT (id, workspace_id, environment_id, installation_id, agent_id, project_id, run_ref, run_id, event_digest, tool, operation, entries, occurred_at) ON nodrail.unanswered_calls TO nodrail_app",
  );
  await run("GRANT SELECT ON nodrail.unanswered_calls TO nodrail_member_read");
  await run(
    "GRANT SELECT (id, received_at), DELETE ON nodrail.unanswered_calls TO nodrail_maintenance",
  );
  // The application signs, activates the pending key, and retires a key by
  // clearing its private half.
  await run(
    "GRANT SELECT, INSERT, UPDATE (secret_sealed, activated_at, retired_at) ON nodrail.workspace_signing_keys TO nodrail_app",
  );
  await run(
    "GRANT SELECT (id, workspace_id, public_key, created_at, activated_at, retired_at) ON nodrail.workspace_signing_keys TO nodrail_member_read",
  );
}

export class SharedLimitsAndSignedAnswers9999997900000 implements MigrationInterface {
  // Up runs outside one transaction: each catalog change is brief on its
  // own, and the index is built without blocking writes.
  transaction = false;

  async up(runner: QueryRunner) {
    for (const { table, columns, check, rule } of COLUMNS) {
      await briefly(runner, () =>
        runner.query(`
          ALTER TABLE nodrail.${table}
            ${columns.map((column) => `ADD COLUMN IF NOT EXISTS ${column}`).join(", ")};
          ALTER TABLE nodrail.${table} DROP CONSTRAINT IF EXISTS ${check};
          ALTER TABLE nodrail.${table} ADD CONSTRAINT ${check}
            CHECK (${rule}) NOT VALID;
        `),
      );
      await briefly(runner, () =>
        runner.query(
          `ALTER TABLE nodrail.${table} VALIDATE CONSTRAINT ${check}`,
        ),
      );
    }
    // People's reads of an event are column by column: the key's name, as
    // its revision is, but not the value's digest, which can be guessed at.
    await briefly(runner, () =>
      runner.query(
        "GRANT SELECT (subject_key) ON nodrail.contract_events TO nodrail_member_read",
      ),
    );
    // A build that failed leaves an invalid index: built again from scratch.
    await runner.query(
      "DROP INDEX CONCURRENTLY IF EXISTS nodrail.contract_events_by_key",
    );
    await runner.query(
      `CREATE INDEX CONCURRENTLY contract_events_by_key ON nodrail.contract_events
         (workspace_id, environment_id, evidence, subject_key, subject_value_digest, seq)
       WHERE subject_key IS NOT NULL`,
    );
    await briefly(runner, async () => {
      // All of these or none: they are there when an earlier run got here.
      const [{ made }]: [{ made: boolean }] = await runner.query(
        "SELECT to_regclass('nodrail.active_calls') IS NOT NULL AS made",
      );
      if (made) return;
      for (const sql of TABLES) await runner.query(sql);
      await secure((sql) => runner.query(sql));
    });
  }

  // TypeORM undoes a migration inside one transaction whatever
  // `transaction` says, so nothing here runs CONCURRENTLY.
  async down(runner: QueryRunner) {
    const run = (sql: string) => runner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    // Forced row security would hide every workspace's rows from the owner:
    // lifted for these statements, inside the migration's transaction.
    for (const table of COLUMNS.map((each) => each.table)) {
      await run(`ALTER TABLE nodrail.${table} NO FORCE ROW LEVEL SECURITY`);
      await run(
        `DELETE FROM nodrail.${table} WHERE ${table === "evidence_requirements" ? HISTORICAL : "subject_key IS NOT NULL"}`,
      );
      await run(`ALTER TABLE nodrail.${table} FORCE ROW LEVEL SECURITY`);
    }
    await run("DROP INDEX IF EXISTS nodrail.contract_events_by_key");
    for (const { table, columns, check } of COLUMNS)
      await run(`
        ALTER TABLE nodrail.${table} DROP CONSTRAINT IF EXISTS ${check};
        ALTER TABLE nodrail.${table}
          ${columns.map((column) => `DROP COLUMN IF EXISTS ${column.split(" ")[0]}`).join(", ")};
      `);
    await run(
      `ALTER TABLE nodrail.contract_events ADD CONSTRAINT contract_events_subject CHECK (${SUBJECT.down}) NOT VALID`,
    );
    await run(
      `ALTER TABLE nodrail.evidence_bindings ADD CONSTRAINT evidence_bindings_values CHECK (${BINDING.down})`,
    );
    // Policies, grants, indexes and keys go with each table.
    for (const table of [...NEW].reverse())
      await run(`DROP TABLE IF EXISTS nodrail.${table}`);
  }
}
