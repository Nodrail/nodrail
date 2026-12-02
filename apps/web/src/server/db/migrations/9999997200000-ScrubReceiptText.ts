import type { MigrationInterface, QueryRunner } from "typeorm";
import { briefly } from "../batched-migration";

/**
 * Receipt text is local first. Before it was, a declared receipt's value
 * kept with a run (`run_steps.receipt.contract.value`) and the
 * authoritative event Cloud kept of it (`contract_events.payload`) held
 * every value but classified ones, free text included. This takes that
 * text out of every row the new path didn't write (a run step without the
 * `shared-only` mark; every authoritative receipt event), keeping the
 * verdict, enums, numbers, dates and booleans, and text a contract marks
 * `share: cloud` (a contract older than `share` marks none, so no free
 * text of an old row survives). Each value is
 * read against the contract it was validated with; without that revision
 * every string goes. Rows are rewritten 500 at a time, each batch in a
 * transaction that waits at most 3 s for a lock, so a busy table is never
 * held. Running it again changes nothing.
 *
 * It also indexes finished steps by time, for GET /runs/receipts.
 *
 * Self-contained: it reads resolved shapes as stored, not through the
 * engine, so a later engine can't change what it did.
 */
const steps = "nodrail.run_steps";
const events = "nodrail.contract_events";
const revisions = "nodrail.contract_revisions";
const BATCH = 500;

type Property = {
  type?: string;
  classification?: string | null;
  share?: string;
  properties?: Record<string, Property>;
  of?: Property;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isText = (property: Property) =>
  property.type === "string" ||
  (property.type === "list" && property.of?.type === "string");

/** Without a contract: every string goes, numbers and booleans stay. */
function withoutStrings(value: unknown): unknown {
  if (typeof value === "string") return undefined;
  if (Array.isArray(value))
    return value.map(withoutStrings).filter((item) => item !== undefined);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => {
      const kept = withoutStrings(item);
      return kept === undefined ? [] : [[key, kept]];
    }),
  );
}

function keptValue(property: Property, value: unknown): unknown {
  if (property.classification) return undefined;
  // Text the contract shares was already redacted and capped as it came in.
  if (isText(property)) return property.share === "cloud" ? value : undefined;
  if (property.type === "object")
    return isRecord(value)
      ? keptObject(property.properties ?? {}, value)
      : undefined;
  if (property.type === "list" && property.of)
    return Array.isArray(value)
      ? value.map((item) => keptValue(property.of!, item))
      : undefined;
  return value;
}

/** A value with only what isn't free text, classified or undeclared. */
function keptObject(
  properties: Record<string, Property>,
  value: Record<string, unknown>,
) {
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => {
      const property = Object.hasOwn(properties, key)
        ? properties[key]
        : undefined;
      const kept = property ? keptValue(property, item) : undefined;
      return kept === undefined ? [] : [[key, kept]];
    }),
  );
}

/** What a stored value keeps: by its contract, else no strings at all. */
function scrubbedValue(
  value: unknown,
  schema: { properties?: Record<string, Property> } | null,
) {
  if (!isRecord(value)) return value;
  return schema?.properties
    ? keptObject(schema.properties, value)
    : withoutStrings(value);
}

type Row = { id: string; value: unknown; schema: Property | null };

/** Rewrites rows `select` picks after `from`, a batch at a time; the last id, or null. */
async function inBatches(
  runner: QueryRunner,
  select: string,
  write: (row: Row) => Promise<unknown>,
) {
  const batch = (from: string | null) =>
    briefly(runner, async (): Promise<string | null> => {
      const rows = (await runner.query(select, [from, BATCH])) as Row[];
      for (const row of rows) await write(row);
      return rows.at(-1)?.id ?? null;
    });
  for (let after = await batch(null); after !== null;)
    after = await batch(after);
}

const POLICY = "receipt_text_scrub";

export class ScrubReceiptText9999997200000 implements MigrationInterface {
  /** What a stored value keeps, for tests: the migration's own rule. */
  static readonly scrubbed = scrubbedValue;

  // Separate transactions: each batch is short, and the index is built
  // concurrently, which no transaction may hold.
  transaction = false;

  async up(runner: QueryRunner) {
    // Row security binds the owner too (FORCE): lifted for the scrub only.
    await briefly(runner, () =>
      runner.query(
        [steps, events, revisions]
          .map(
            (table) => `DROP POLICY IF EXISTS ${POLICY} ON ${table};
              CREATE POLICY ${POLICY} ON ${table}
                TO CURRENT_USER USING (true) WITH CHECK (true);`,
          )
          .join("\n"),
      ),
    );
    try {
      await inBatches(
        runner,
        `SELECT s.id, s.receipt->'contract'->'value' AS value, r.schema
         FROM ${steps} s
         LEFT JOIN ${revisions} r
           ON r.workspace_id = s.workspace_id AND r.surface = 'receipt'
          AND r.digest = s.receipt->'contract'->>'contract'
         WHERE s.receipt ? 'contract'
           AND s.receipt->>'text' IS DISTINCT FROM 'shared-only'
           AND ($1::uuid IS NULL OR s.id > $1)
         ORDER BY s.id LIMIT $2`,
        (row) =>
          runner.query(
            `UPDATE ${steps}
             SET receipt = CASE
                   WHEN jsonb_typeof(receipt->'contract'->'value') = 'object'
                   THEN jsonb_set(receipt, '{contract,value}', $2::jsonb)
                   ELSE receipt END || '{"text":"shared-only"}'
             WHERE id = $1`,
            [row.id, JSON.stringify(scrubbedValue(row.value, row.schema))],
          ),
      );
      await inBatches(
        runner,
        `SELECT e.id, e.payload AS value, r.schema
         FROM ${events} e
         LEFT JOIN ${revisions} r
           ON r.workspace_id = e.workspace_id AND r.surface = 'receipt'
          AND r.digest = e.contract_digest
         WHERE e.surface = 'receipt' AND e.authority = 'authoritative'
           AND e.payload <> '{}'
           AND ($1::uuid IS NULL OR e.id > $1)
         ORDER BY e.id LIMIT $2`,
        (row) =>
          runner.query(
            `UPDATE ${events} SET payload = $2::jsonb WHERE id = $1`,
            [row.id, JSON.stringify(scrubbedValue(row.value, row.schema))],
          ),
      );
    } finally {
      await briefly(runner, () =>
        runner.query(
          [steps, events, revisions]
            .map((table) => `DROP POLICY IF EXISTS ${POLICY} ON ${table};`)
            .join("\n"),
        ),
      );
    }
    await runner.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "run_steps_by_finish"
         ON ${steps} ("workspace_id", "finished_at")`,
    );
  }

  async down(runner: QueryRunner) {
    // Scrubbed text is gone for good; only the index comes out. Taking
    // migrations back may run inside a transaction, so not concurrently:
    // dropping an index holds the table only for a moment.
    await runner.query(`DROP INDEX IF EXISTS nodrail."run_steps_by_finish"`);
  }
}
