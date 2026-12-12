// SharedLimitsAndSignedAnswers on a database with 74 migrations and rows in
// the tables it changes: nothing is lost or rewritten, the server before it
// still writes as it did, up runs again from wherever it stopped, and down
// goes back, with evidence about a key and nothing else removed.
import { randomUUID } from "node:crypto";
import type { QueryRunner } from "typeorm";
import { expect, test } from "vitest";
import { SharedLimitsAndSignedAnswers9999997900000 } from "@/server/db/migrations/9999997900000-SharedLimitsAndSignedAnswers";
import {
  backendTestDatabase,
  revertMigrationsThrough,
  withMigrationScratch,
} from "../support/local-stack";

const NAME = "SharedLimitsAndSignedAnswers";
const CHANGED = [
  "contract_events",
  "evidence_bindings",
  "evidence_requirements",
];
const ADDED = ["active_calls", "unanswered_calls", "workspace_signing_keys"];
const DIGEST = `sha256:${"c".repeat(64)}`;
const [workspace, environment, project, verifier, person] = Array.from(
  { length: 5 },
  () => randomUUID(),
);

/** Inserts with no foreign keys to satisfy; every check still applies. */
async function insert(
  seed: QueryRunner,
  table: string,
  row: Record<string, unknown>,
) {
  const names = Object.keys(row);
  await seed.query("SET session_replication_role = replica");
  try {
    await seed.query(
      `INSERT INTO nodrail.${table} (${names.map((name) => `"${name}"`).join(", ")})
       VALUES (${names.map((_, index) => `$${index + 1}`).join(", ")})`,
      Object.values(row),
    );
  } finally {
    await seed.query("SET session_replication_role = origin");
  }
}

/** A verifier's event, as `ingestEvidence` writes one today. */
const event = (key: string) => ({
  workspace_id: workspace,
  environment_id: environment,
  authority: "authoritative",
  producer_class: "externally-verified",
  surface: "evidence",
  contract_name: "ci-result",
  contract_digest: DIGEST,
  projection_digest: DIGEST,
  verifier_id: verifier,
  evidence: "ci-tests",
  idempotency_key: key,
  subject_revision: DIGEST,
  subject_source: "externally-verified",
  capture: "captured",
  validation: "valid",
  validated_by: "server",
  projection_validation: "valid",
  provenance: "{}",
  body_digest: DIGEST,
  occurred_at: new Date(),
});
const published = (revision: string) => ({
  workspace_id: workspace,
  environment_id: environment,
  project_id: project,
  workspace_revision: revision.repeat(64),
  evidence: "ci-tests",
  published_by: person,
});
const binding = (revision: string) => ({
  ...published(revision),
  contract_digest: DIGEST,
  verifiers: ["github-actions"],
  subject: "revision",
});
const requirement = (revision: string) => ({
  ...published(revision),
  gate: "merge",
  requirement_index: 0,
  authority: "externally-verified",
});
/** The same event about a key's value, which only the new schema takes. */
const keyed = (key: string) => ({
  ...event(key),
  subject_revision: null,
  subject_key: "issue",
  subject_value_digest: "d".repeat(64),
});

test(
  "upgrades a database with rows, again from halfway, and goes back down",
  () =>
    withMigrationScratch(
      `${backendTestDatabase().database}_shared`,
      [SharedLimitsAndSignedAnswers9999997900000],
      async ({ owner, seed, ownerUrl }) => {
        /** The tables' columns, checks, indexes, policies and grants. */
        const shape = () =>
          seed.query(
            `SELECT 'column' AS kind, table_name AS t, column_name || ' ' || data_type || ' ' || is_nullable AS what
               FROM information_schema.columns
               WHERE table_schema = 'nodrail' AND table_name = ANY($1)
             UNION ALL
             SELECT 'constraint', conrelid::regclass::text, conname || ' ' || convalidated || ' ' || pg_get_constraintdef(oid)
               FROM pg_constraint
               WHERE connamespace = 'nodrail'::regnamespace AND conrelid::regclass::text = ANY($2)
             UNION ALL
             SELECT 'index', tablename, indexdef FROM pg_indexes
               WHERE schemaname = 'nodrail' AND tablename = ANY($1)
             UNION ALL
             SELECT 'grant', table_name, grantee || ' ' || privilege_type || ' ' || column_name
               FROM information_schema.column_privileges
               WHERE table_schema = 'nodrail' AND table_name = ANY($1)
                 AND grantee LIKE 'nodrail\\_%' AND grantee <> 'nodrail_owner'
             ORDER BY 1, 2, 3`,
            [
              [...CHANGED, ...ADDED],
              [...CHANGED, ...ADDED].map((table) => `nodrail.${table}`),
            ],
          );
        const ids = async () =>
          Object.fromEntries(
            await Promise.all(
              CHANGED.map(async (table) => {
                const rows: { id: string }[] = await seed.query(
                  `SELECT id FROM nodrail.${table} ORDER BY id`,
                );
                return [table, rows.map(({ id }) => id)] as const;
              }),
            ),
          );
        const after = await shape();

        revertMigrationsThrough(ownerUrl, NAME);
        const before = await shape();
        expect(
          before.filter(({ t }: { t: string }) => ADDED.includes(t)),
        ).toEqual([]);
        for (const n of [1, 2, 3])
          await insert(seed, "contract_events", event(`old-${n}`));
        await insert(seed, "evidence_bindings", binding("1"));
        await insert(seed, "evidence_requirements", requirement("1"));
        await expect(
          insert(seed, "contract_events", keyed("early")),
        ).rejects.toThrow(/subject_key/);
        const kept = await ids();

        // Up, over a run that stopped after its columns and an index that
        // was left invalid, then up again with nothing left to do.
        await seed.query(
          `ALTER TABLE nodrail.contract_events ADD COLUMN subject_key text, ADD COLUMN subject_value_digest text;
           CREATE INDEX contract_events_by_key ON nodrail.contract_events (workspace_id);`,
        );
        await seed.query(
          "ALTER TABLE nodrail.contract_events OWNER TO nodrail_owner",
        );
        await owner.runMigrations();
        expect(await shape()).toEqual(after);
        await seed.query("DELETE FROM nodrail_migrations WHERE name LIKE $1", [
          `${NAME}%`,
        ]);
        await owner.runMigrations();
        expect(await shape()).toEqual(after);
        expect(await ids()).toEqual(kept);
        expect(
          await seed.query(
            `SELECT count(*)::int AS n FROM nodrail.contract_events
             WHERE subject_key IS NULL AND subject_value_digest IS NULL`,
          ),
        ).toEqual([{ n: 3 }]);

        // The server before it names no new column, and writes as it did.
        await insert(seed, "contract_events", event("old-4"));
        await insert(seed, "evidence_bindings", binding("2"));
        await insert(seed, "evidence_requirements", requirement("2"));
        const both = await ids();

        // What the new schema takes goes with it; the rest stays.
        await insert(seed, "contract_events", keyed("new-1"));
        await insert(seed, "evidence_bindings", {
          ...binding("3"),
          subject: "key",
          subject_key: "issue",
        });
        await insert(seed, "evidence_requirements", {
          ...requirement("3"),
          max_age_seconds: 3600,
        });
        revertMigrationsThrough(ownerUrl, NAME);
        // The old check is back for every new row, without a scan of the
        // table under the lock `down` holds; the next `up` replaces it.
        expect(await shape()).toEqual(
          before.map((row: { what: string }) =>
            row.what.startsWith("contract_events_subject true ")
              ? {
                  ...row,
                  what: `${row.what.replace(" true ", " false ")} NOT VALID`,
                }
              : row,
          ),
        );
        await expect(
          insert(seed, "contract_events", {
            ...event("bad"),
            subject_source: null,
          }),
        ).rejects.toThrow(/contract_events_subject/);
        expect(await ids()).toEqual(both);
        await owner.runMigrations();
        expect(await shape()).toEqual(after);
      },
    ),
  180_000,
);
