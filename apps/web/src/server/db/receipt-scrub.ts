// Taking receipt text out of what Cloud kept before receipt text was local
// first: the free text of a declared receipt's value kept with its run step,
// the agent-written prose in that step's refusal reason, and the text of
// the receipt events kept of it (authoritative and reported alike). The
// ScrubReceiptText migration runs this, and so does
// `scripts/scrub-receipt-text.ts` once more after a deploy, for the rows an
// older server wrote between the migration and the cutover.
//
// It reads resolved shapes as stored, never through the engine, so a later
// engine can't change what it does: a value keeps its verdict, enums,
// numbers, dates, booleans and the text its contract marks `share: cloud`,
// and nothing classified or undeclared. Without its contract revision, a
// value keeps its `verdict` and no other string. Rows go 500 at a time,
// each batch in a transaction that waits at most 3 s for a lock and is
// tried again a few times when it can't get one. Running it again changes
// nothing: a scrubbed step is marked `shared-only`, which the new server
// writes too, and a scrubbed event scrubs to itself.
import type { QueryRunner } from "typeorm";
import { safeCode } from "../../contracts/v1/issue-codes";

const steps = "nodrail.run_steps";
const events = "nodrail.contract_events";
const revisions = "nodrail.contract_revisions";
const BATCH = 500;
const TRIES = 5;
const POLICY = "receipt_text_scrub";

/** A step whose kept value holds no unshared text, as lists may show it. */
export const SHARED_ONLY = "shared-only";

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
  // Text the contract shares was redacted and capped as it came in.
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

/**
 * What a stored value keeps: by its contract; without one, its `verdict`
 * and no other string.
 */
export function scrubbedValue(
  value: unknown,
  schema: { properties?: Record<string, Property> } | null,
) {
  if (!isRecord(value)) return value;
  if (schema?.properties) return keptObject(schema.properties, value);
  const kept = withoutStrings(value) as Record<string, unknown>;
  return typeof value.verdict === "string"
    ? { verdict: value.verdict, ...kept }
    : kept;
}

/** The setup is out of date: what a receipt read with another contract says. */
export const OUT_OF_DATE =
  "the hook's receipt contract is out of date: run nodrail apply";

type Issue = { path: string; code: string };

/**
 * Why a receipt isn't usable, from paths and codes only, never prose that
 * could quote what the agent wrote: the reason Cloud keeps and answers.
 */
export function reasonFrom(
  state: "missing" | "invalid",
  issues: readonly Issue[],
) {
  if (state === "missing") return "no receipt ended the step's final message";
  if (issues.length > 0 && issues.every(({ code }) => code === "contract"))
    return OUT_OF_DATE;
  const list = issues.map(({ path, code }) => `${path}: ${code}`).join(", ");
  return `the receipt doesn't follow its contract${list ? ` (${list})` : ""}`;
}

/** A kept record's issues with allowed codes, and its reason from them. */
function scrubbedRecord(record: Record<string, unknown>) {
  const issues = (Array.isArray(record.issues) ? record.issues : [])
    .filter(isRecord)
    .map((issue) => ({
      path: typeof issue.path === "string" ? issue.path : "(value)",
      code: safeCode(issue.code),
    }));
  const state = record.state;
  return {
    issues,
    reason:
      state === "missing" || state === "invalid"
        ? reasonFrom(state, issues)
        : null,
  };
}

type Row = {
  id: string;
  value: unknown;
  schema: Property | null;
  record?: Record<string, unknown> | null;
};

const lockTimedOut = (error: unknown) =>
  (error as { driverError?: { code?: string }; code?: string })?.driverError
    ?.code === "55P03" || (error as { code?: string })?.code === "55P03";

/** One transaction that waits at most 3 s for a lock, tried a few times. */
async function briefly<T>(runner: QueryRunner, work: () => Promise<T>) {
  for (let attempt = 1; ; attempt += 1) {
    await runner.startTransaction();
    try {
      await runner.query("SET LOCAL lock_timeout = '3s'");
      const result = await work();
      await runner.commitTransaction();
      return result;
    } catch (error) {
      await runner.rollbackTransaction();
      if (!lockTimedOut(error) || attempt >= TRIES) throw error;
      await new Promise((done) => setTimeout(done, attempt * 1000));
    }
  }
}

/** Rewrites rows `select` picks, a batch at a time, in id order. */
async function inBatches(
  runner: QueryRunner,
  select: string,
  write: (row: Row) => Promise<unknown>,
) {
  let after: string | null = null;
  do {
    after = await briefly(runner, async (): Promise<string | null> => {
      const rows = (await runner.query(select, [after, BATCH])) as Row[];
      for (const row of rows) await write(row);
      return rows.at(-1)?.id ?? null;
    });
  } while (after !== null);
}

export type ScrubCounts = {
  steps: number;
  events: number;
  /** Rows read without their contract revision: every string but the verdict went. */
  withoutRevision: number;
};

async function scrubSteps(runner: QueryRunner, counts: ScrubCounts) {
  await inBatches(
    runner,
    `SELECT s.id, s.receipt->'contract'->'value' AS value,
            s.receipt->'contract' AS record, r.schema
     FROM ${steps} s
     LEFT JOIN ${revisions} r
       ON r.workspace_id = s.workspace_id AND r.surface = 'receipt'
      AND r.digest = s.receipt->'contract'->>'contract'
     WHERE s.receipt ? 'contract'
       AND s.receipt->>'text' IS DISTINCT FROM '${SHARED_ONLY}'
       AND ($1::uuid IS NULL OR s.id > $1)
     ORDER BY s.id LIMIT $2
     FOR UPDATE OF s`,
    async (row) => {
      const { issues, reason } = scrubbedRecord(row.record ?? {});
      const value = isRecord(row.value)
        ? scrubbedValue(row.value, row.schema)
        : row.value;
      counts.steps += 1;
      if (!row.schema && isRecord(row.value)) counts.withoutRevision += 1;
      await runner.query(
        `UPDATE ${steps}
         SET receipt = jsonb_set(jsonb_set(jsonb_set(receipt,
               '{contract,value}', $2::jsonb),
               '{contract,issues}', $3::jsonb),
               '{contract,reason}', $4::jsonb)
             || '{"text":"${SHARED_ONLY}"}'
         WHERE id = $1 AND receipt->>'text' IS DISTINCT FROM '${SHARED_ONLY}'`,
        [
          row.id,
          JSON.stringify(value ?? null),
          JSON.stringify(issues),
          JSON.stringify(reason),
        ],
      );
    },
  );
}

async function scrubEvents(runner: QueryRunner, counts: ScrubCounts) {
  await inBatches(
    runner,
    `SELECT e.id, e.payload AS value, r.schema
     FROM ${events} e
     LEFT JOIN ${revisions} r
       ON r.workspace_id = e.workspace_id AND r.surface = 'receipt'
      AND r.digest = e.contract_digest
     WHERE e.surface = 'receipt' AND e.payload <> '{}'
       AND ($1::uuid IS NULL OR e.id > $1)
     ORDER BY e.id LIMIT $2
     FOR UPDATE OF e`,
    async (row) => {
      counts.events += 1;
      if (!row.schema) counts.withoutRevision += 1;
      await runner.query(
        `UPDATE ${events} SET payload = $2::jsonb WHERE id = $1`,
        [row.id, JSON.stringify(scrubbedValue(row.value, row.schema))],
      );
    },
  );
}

/**
 * Scrubs receipt text from every row the new server didn't write, as the
 * owner (row security binds it too, so it is lifted for this alone).
 * Answers how many rows it read, and how many had no contract revision.
 */
export async function scrubReceiptText(
  runner: QueryRunner,
): Promise<ScrubCounts> {
  const tables = [steps, events, revisions];
  await briefly(runner, () =>
    runner.query(
      tables
        .map(
          (table) => `DROP POLICY IF EXISTS ${POLICY} ON ${table};
            CREATE POLICY ${POLICY} ON ${table}
              TO CURRENT_USER USING (true) WITH CHECK (true);`,
        )
        .join("\n"),
    ),
  );
  const counts: ScrubCounts = { steps: 0, events: 0, withoutRevision: 0 };
  try {
    await scrubSteps(runner, counts);
    await scrubEvents(runner, counts);
  } finally {
    await briefly(runner, () =>
      runner.query(
        tables
          .map((table) => `DROP POLICY IF EXISTS ${POLICY} ON ${table};`)
          .join("\n"),
      ),
    );
  }
  return counts;
}
